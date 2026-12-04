/**
 * Post rooms: y-websocket-server rooms whose document the server can replace
 * with a smaller, rebuilt one while clients stay connected ("rotation").
 *
 * Each room has a generation. A rebuilt document has the next generation,
 * and a random generation ID that the server writes into it, and Yjs must
 * never merge two different documents, because it would keep the content of
 * both. So the room checks the generation of each client before it lets the
 * client's sync messages reach the document. Two documents are the same only
 * when generation and ID match: after the room lost its state (a server
 * restart, a worker failure or an expired room), it can rotate the same
 * document again, to another document with the same number.
 *
 * The room's document is the authority. A client's word changes only what
 * that client gets:
 *
 * - A client says its generation in a `hello` message before its first other
 *   message, and again when the generation changes. A client without `hello`
 *   (an older plugin) has no known generation and cannot rotate.
 * - A room that has no generation yet (a new room, or one that lost its
 *   state) takes it from the first client with content, as y-websocket takes
 *   the content itself from the first client. Until the room rotates or a
 *   client edits its document, one client with a newer generation takes the
 *   room in the same way, so that a tab that slept through a rotation cannot
 *   replace the saved document. The tabs it displaces are stale, and one that
 *   edited the older document is asked to reload.
 * - A client with another document (an older, newer or different generation)
 *   is stale. The server sends it the current document to replace its own,
 *   and ignores its sync messages. A stale client that may have edits the
 *   room does not have is closed with `ROOM_DOCUMENT_REPLACED_CLOSE_CODE`
 *   instead, and keeps them until the user reloads: one that says it has
 *   unsynced edits, or one that edited its document and last synced with an
 *   earlier instance of the room (`welcome`).
 * - No client can change the generation keys of the room's document. An
 *   update that would is refused, and its connection closed.
 *
 * A rotation starts when the room's document grows past a size threshold and
 * every connection can rotate:
 *
 * 1. The server sends `hold` to each connection. A client holds new local
 *    edits and answers `held`. The server stops forwarding document updates
 *    to a connection after it sent `hold`, so a held client gets no remote
 *    change that could make it apply its held edits. The leader still gets
 *    every update, so that its document matches the server's.
 * 2. When every connection is held, the server asks the leader to `rebuild`.
 * 3. The leader sends the rebuilt document. The server checks that it has the
 *    same content as the room's document and the next generation, then sends
 *    it to each connection in `replace`, and moves the room to it. Clients
 *    then subscribe again with the new generation.
 *
 * On a timeout, a failed check, an `abort` from a client, or when the leader
 * leaves, the server sends the updates that each held connection missed and
 * `release`. Nothing reached the document that is not on the server.
 *
 * After a rotation, the room keeps the previous document for a while (the
 * grace period, `bridgeMs`), in a `GenerationBridge`. Edits of that
 * generation that reach the room late, from a connection that already got
 * `replace` (for example an undo pressed just before the replacement arrived)
 * or from a client that was offline, are applied to it and made again on the
 * shadow, a copy of the rebuilt document. Each change of the shadow is applied
 * to the current document as a Yjs update, so it merges there by Yjs rules. A
 * stale client of that generation first gets the bridge's sync step 1, and
 * after its sync step 2 gets `replace` with the shadow and the updates of the
 * previous document that it did not have. Its document then has the shadow's
 * content, so Gutenberg keeps its undo history; later edits reach it through
 * sync. After the grace period, once the room lost its state, or when the
 * bridge could not carry an edit or the replacement is too large, a stale
 * client gets the current document instead. Clients that cannot rotate are
 * closed with `ROOM_DOCUMENT_REPLACED_CLOSE_CODE` in a rotated room.
 *
 * An edit that the bridge refuses partway, such as one over its change
 * budget, stops the bridge: undoing the part it made leaves items on the
 * shadow that the room's document does not have, and the bridge pairs the
 * documents when it starts, so the shadow cannot be made again from the room.
 * Stale clients of that generation then reload, keeping their content, as
 * after the grace period. Before the shadow, the bridge refused only that
 * edit.
 */

import { docs, getYDoc, setupWSConnection } from '@y/websocket-server/utils';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { randomInt } from 'node:crypto';
import * as Y from 'yjs';

import { BridgeError, GenerationBridge } from './generation-bridge';
import { encodeFrame } from './room-frame';
import { RoomWebSocket } from './room-websocket';
import {
	CAPABILITY_ROTATION,
	MAX_ROTATION_UPDATE_BYTES,
	ROOM_DOCUMENT_REPLACED_CLOSE_CODE,
	RotationProtocolError,
	decodeClientRotationMessage,
	encodeServerRotationMessage,
	isRotationPayload,
	type ServerRotationMessage,
} from './rotation-protocol';

import type { RoomConnection, RoomConnectionHandlers, RoomWorkCallback } from './room-backend';
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';

const RECORD_MAP_KEY = 'document';
const STATE_MAP_KEY = 'state';
const GENERATION_KEY = 'generation';
const GENERATION_ID_KEY = 'generationId';
/** State keys that only the server writes, at a rotation. */
const PROTECTED_STATE_KEYS = new Set( [ GENERATION_KEY, GENERATION_ID_KEY ] );

/** A random ID from 1 to 2^32 - 1, which fits the protocol's varuints. */
function randomId(): number {
	return randomInt( 1, 0xffffffff );
}
const MAX_REBUILD_ATTEMPTS = 3;
// A document made for a rotation waits this long for its first connection.
const ORPHAN_DOC_TIMEOUT = 60_000;
// An empty room keeps its generation, document and cooldown this long. After
// a rotation, every client leaves the room and subscribes again.
const EMPTY_ROOM_RETAIN_MS = 30_000;

export interface RotationSettings {
	/** Rotate a room when its encoded document reaches this size. 0 turns rotation off. */
	thresholdBytes: number;
	/** Time after a rotation, or a failed attempt, before the room can rotate again. */
	cooldownMs: number;
	/**
	 * Time a rotation can take before every client is released. Healthy
	 * rotations hold for 30 to 400 ms, so this leaves room for a slow tab,
	 * and bounds how long an edit or an undo made meanwhile waits.
	 */
	timeoutMs: number;
	/**
	 * Time a stale client of the bridged generation gets to send its edits,
	 * which can be large after a long time offline. Only that client waits.
	 */
	staleClientTimeoutMs: number;
	/** Quiet time after an update before the room measures its document. */
	checkDebounceMs: number;
	/** Longest time between the first update past the threshold and the measurement. */
	checkMaxWaitMs: number;
	/**
	 * The grace period: time after a rotation during which the room carries
	 * edits of the previous generation into the current one, and a tab of
	 * that generation that comes back keeps its undo history. An empty
	 * rotated room is kept at least this long too. The default matches the
	 * cooldown, so that a room keeps the documents of one previous
	 * generation at most.
	 */
	bridgeMs: number;
}

function readIntFromEnv( name: string, defaultValue: number ): number {
	const parsed = parseInt( process.env[ name ] || '', 10 );
	return Number.isNaN( parsed ) || parsed < 0 ? defaultValue : parsed;
}

export const rotationSettings: RotationSettings = {
	thresholdBytes: readIntFromEnv( 'VIP_RTC_WS_ROTATION_THRESHOLD_BYTES', 1024 * 1024 ),
	cooldownMs: readIntFromEnv( 'VIP_RTC_WS_ROTATION_COOLDOWN_SECONDS', 300 ) * 1000,
	timeoutMs: readIntFromEnv( 'VIP_RTC_WS_ROTATION_TIMEOUT_SECONDS', 3 ) * 1000,
	staleClientTimeoutMs: 10_000,
	checkDebounceMs: 1000,
	checkMaxWaitMs: 5000,
	bridgeMs: readIntFromEnv( 'VIP_RTC_WS_ROTATION_BRIDGE_SECONDS', 300 ) * 1000,
};

export type RotationOutcome = 'rotated' | 'aborted' | 'skipped';

export interface RotationRecord {
	outcome: RotationOutcome;
	reason: string;
	durationSeconds: number;
	bytesBefore: number;
	bytesAfter: number;
}

let reportRotation: ( record: RotationRecord ) => void = () => undefined;

/** Receive each rotation outcome, for metrics. */
export function setRotationReporter( reporter: ( record: RotationRecord ) => void ): void {
	reportRotation = reporter;
}

function log( level: 'info' | 'warn', event: string, details: Record< string, unknown > ): void {
	const line = JSON.stringify( {
		timestamp: new Date().toISOString(),
		level,
		service: 'vip-rtc-websocket-server',
		event,
		pid: process.pid,
		...details,
	} );
	if ( level === 'warn' ) {
		// eslint-disable-next-line no-console
		console.warn( line );
	} else {
		// eslint-disable-next-line no-console
		console.log( line );
	}
}

type ConnectionState =
	/** No message yet. */
	| 'pending'
	/** Stale, and the room waits for its sync step 2 to carry its edits into the current document. */
	| 'bridging'
	/** Stale, and the room has no document to send yet. */
	| 'waiting'
	/** Syncs with the room's document. */
	| 'attached'
	/** Got a replacement document, or is stale. Its sync messages are ignored. */
	| 'retired'
	| 'closed';

interface PostConnection {
	readonly handlers: RoomConnectionHandlers;
	state: ConnectionState;
	capable: boolean;
	/** `undefined` until a hello, or without one. `null` for an empty client document. */
	generation: number | null | undefined;
	/** The generation ID from the client's hello, or 0. */
	generationId: number;
	/** The client said that it edited its current document, or sent an edit since. */
	edited: boolean;
	/** The room instance that the client last synced with, from its hello. */
	roomInstance: number;
	socket: RoomWebSocket | null;
	holdSent: boolean;
	held: boolean;
	/** The room's document when `hold` was sent, to send the updates that the client missed. */
	holdSnapshot: Y.Snapshot | null;
	/** The client said that it made edits while it was not synced. */
	unsyncedEdits: boolean;
	/** Updates that a bridging connection sent before its sync step 2. */
	bridgeBacklog: Uint8Array[];
	bridgeBacklogBytes: number;
	/** A late update of this retired connection could not be carried over. */
	lateUpdateDropped: boolean;
	/** The state vector of a bridging client's document, from its sync step 1. */
	stateVector: Uint8Array | null;
}

interface Rotation {
	id: number;
	leader: PostConnection;
	phase: 'holding' | 'rebuilding';
	attempts: number;
	startedAt: number;
	bytesBefore: number;
	timer: ReturnType< typeof setTimeout >;
}

interface PostRoom {
	readonly name: string;
	/** Increases with each document the room uses. The y-websocket-server document name includes it. */
	epoch: number;
	/** The generation of the room's document. `undefined` until a client with content joins. */
	generation: number | undefined;
	/** The ID of the room's generation, or 0 for a document never rotated. */
	generationId: number;
	/**
	 * A newer document can no longer take the room: the room rotated and gave
	 * its document's identity, a newer document already took the room, or a
	 * client edited the room's document. See `moveToNewerGeneration`.
	 */
	identityFixed: boolean;
	/** Random for each room object, so a client can tell that the room lost its state. */
	readonly instance: number;
	readonly connections: Set< PostConnection >;
	rotation: Rotation | null;
	/** Grows with each document update, and is set to the measured size after a check. */
	sizeEstimate: number;
	/**
	 * The size of the document once clients settled after the last rotation.
	 * Clients re-create the tombstones of their recent undo levels, so the
	 * size right after a rotation is too small to compare against.
	 */
	settledBytes: number;
	/** The next measurement sets `settledBytes`. */
	needsSettledBytes: boolean;
	deleteTimer: ReturnType< typeof setTimeout > | null;
	/** The estimate at which the next check runs. */
	nextCheckBytes: number;
	cooldownUntil: number;
	checkTimer: ReturnType< typeof setTimeout > | null;
	checkDeadline: number;
	skipLogged: boolean;
	/** The previous generation, while the room carries its late edits over. */
	bridge: GenerationBridge | null;
	bridgeTimer: ReturnType< typeof setTimeout > | null;
	/**
	 * The bridge's target: the rebuilt document as it was at the rotation,
	 * with every edit that the bridge carried over since. Each of its changes
	 * is applied to the room's document. It has the same content as the
	 * bridge's copy of the previous document, so a stale client of that
	 * generation can get it with the updates that it missed, and keep its
	 * undo history. See `sendReplacement`.
	 */
	shadow: Y.Doc | null;
	/**
	 * The shadow has the content of the bridge's copy of the previous
	 * document. False after an edit that the bridge could not carry over.
	 */
	shadowInStep: boolean;
	/** The changes of the shadow during the edit that the bridge is carrying. */
	shadowUpdates: Uint8Array[];
	/**
	 * The document of an empty rotated room. y-websocket-server drops a
	 * document when its last connection leaves, and a rotated document exists
	 * nowhere else until a client saves the post.
	 */
	snapshot: { docName: string; update: Uint8Array } | null;
}

const rooms = new Map< string, PostRoom >();
let nextRotationId = 1;

function docName( room: PostRoom ): string {
	return room.epoch === 0 ? room.name : `${ room.name }#${ room.epoch }`;
}

function currentDoc( room: PostRoom ): Y.Doc {
	const name = docName( room );
	const doc = getYDoc( name );
	if ( room.snapshot ) {
		// Only into the document it came from: two generations must never merge.
		if ( room.snapshot.docName === name ) {
			Y.applyUpdateV2( doc, room.snapshot.update );
		}
		room.snapshot = null;
	}
	return doc;
}

function isEmptyDoc( doc: Y.Doc ): boolean {
	return doc.store.clients.size === 0;
}

function getRoom( name: string ): PostRoom {
	let room = rooms.get( name );
	if ( ! room ) {
		room = {
			name,
			epoch: 0,
			generation: undefined,
			generationId: 0,
			identityFixed: false,
			instance: randomId(),
			connections: new Set(),
			rotation: null,
			sizeEstimate: 0,
			settledBytes: 0,
			needsSettledBytes: false,
			deleteTimer: null,
			nextCheckBytes: 0,
			cooldownUntil: 0,
			checkTimer: null,
			checkDeadline: 0,
			skipLogged: false,
			bridge: null,
			bridgeTimer: null,
			shadow: null,
			shadowInStep: false,
			shadowUpdates: [],
			snapshot: null,
		};
		rooms.set( name, room );
	}
	if ( room.deleteTimer ) {
		clearTimeout( room.deleteTimer );
		room.deleteTimer = null;
	}
	return room;
}

/** Whether a room holds one post, rather than a collection or another entity. */
export function isPostRoom( room: string ): boolean {
	return /^site-\d+\/postType\/[^/]+-\d+$/.test( room );
}

/** Delete every post room and its documents, for tests. */
export function deleteAllPostRoomsForTests(): void {
	for ( const room of Array.from( rooms.values() ) ) {
		for ( const connection of Array.from( room.connections ) ) {
			closeConnection( room, connection, false );
		}
		if ( room.deleteTimer ) {
			clearTimeout( room.deleteTimer );
		}
		deleteRoom( room );
	}
	for ( const [ name, doc ] of Array.from( docs ) ) {
		// The documents of a rotated room have its epoch after `#`.
		if ( isPostRoom( name.replace( /#\d+$/, '' ) ) ) {
			docs.delete( name );
			doc.destroy();
		}
	}
}

/** The generation of a post room's document, for tests. */
export function getPostRoomGeneration( name: string ): number | undefined {
	return rooms.get( name )?.generation;
}

/** The current y-websocket-server document of a post room, for tests. */
export function getPostRoomDoc( name: string ): Y.Doc | undefined {
	const room = rooms.get( name );
	return room ? docs.get( docName( room ) ) : undefined;
}

/** The bridge's documents of a post room, for tests. */
export function getPostRoomBridgeForTests(
	name: string
): { oldDoc: Y.Doc; shadow: Y.Doc; inStep: boolean } | null {
	const room = rooms.get( name );
	return room?.bridge && room.shadow
		? { oldDoc: room.bridge.oldDoc, shadow: room.shadow, inStep: room.shadowInStep }
		: null;
}

function sendPayload( room: PostRoom, connection: PostConnection, payload: Uint8Array ): void {
	connection.handlers.send( encodeFrame( room.name, payload ) );
}

function sendRotation(
	room: PostRoom,
	connection: PostConnection,
	message: ServerRotationMessage
): void {
	sendPayload( room, connection, encodeServerRotationMessage( message ) );
}

function isSyncContent( payload: Uint8Array ): boolean {
	// A sync message (0) that is step 2 (1) or an update (2).
	return payload[ 0 ] === 0 && ( payload[ 1 ] === 1 || payload[ 1 ] === 2 );
}

const SYNC_STEP_1 = 0;
const SYNC_STEP_2 = 1;

/** The state vector of a sync step 1, or null when it is not a valid one. */
function readStateVector( payload: Uint8Array ): Uint8Array | null {
	try {
		const decoder = decoding.createDecoder( payload );
		decoding.readVarUint( decoder );
		decoding.readVarUint( decoder );
		const stateVector = decoding.readVarUint8Array( decoder );
		Y.decodeStateVector( stateVector );
		// A copy, so that the connection does not keep the whole message.
		return stateVector.slice();
	} catch {
		return null;
	}
}

function encodeSyncStep1( stateVector: Uint8Array ): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, 0 );
	encoding.writeVarUint( encoder, 0 );
	encoding.writeVarUint8Array( encoder, stateVector );
	return encoding.toUint8Array( encoder );
}

function encodeSyncUpdate( update: Uint8Array ): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, 0 );
	encoding.writeVarUint( encoder, 2 );
	encoding.writeVarUint8Array( encoder, update );
	return encoding.toUint8Array( encoder );
}

function attach( room: PostRoom, connection: PostConnection ): void {
	if ( connection.state === 'attached' ) {
		return;
	}
	const socket = new RoomWebSocket( ( payload, callback ) => {
		const rotation = room.rotation;
		// A held connection gets no updates until the rotation ends. See the
		// module comment. A reply to its own sync step 1 still goes through.
		if (
			rotation &&
			connection.holdSent &&
			connection !== rotation.leader &&
			payload[ 0 ] === 0 &&
			payload[ 1 ] === 2
		) {
			callback?.();
			return;
		}
		connection.handlers.send( encodeFrame( room.name, payload ), callback );
	} );
	socket.once( 'close', () => {
		// A detach clears `socket` first. Any other close comes from
		// y-websocket-server, after a failed send.
		if ( connection.socket === socket ) {
			connection.socket = null;
			closeConnection( room, connection, true );
		}
	} );
	connection.socket = socket;
	connection.state = 'attached';
	// Before any document update, so that the client knows which room has its edits.
	sendRotation( room, connection, { kind: 'welcome', roomInstance: room.instance } );
	// `setupWSConnection` reads the request only when no document name is given.
	setupWSConnection( socket as unknown as WebSocket, {} as IncomingMessage, {
		docName: docName( room ),
	} );
	if ( room.rotation ) {
		sendHold( room, connection );
	}
}

/** Leave the room's document without closing the client's connection. */
function detach( connection: PostConnection ): void {
	const socket = connection.socket;
	connection.socket = null;
	socket?.close();
}

/**
 * @param code A room close code that tells the client not to subscribe again.
 *             Without one, the client subscribes again.
 */
function closeConnection(
	room: PostRoom,
	connection: PostConnection,
	notify: boolean,
	code?: number
): void {
	if ( connection.state === 'closed' ) {
		return;
	}
	const wasAttached = connection.state === 'attached';
	connection.state = 'closed';
	if (
		wasAttached &&
		room.generation &&
		! Array.from( room.connections ).some( other => other.state === 'attached' )
	) {
		// The last connection of the document is leaving. See `snapshot`.
		room.snapshot = {
			docName: docName( room ),
			update: Y.encodeStateAsUpdateV2( currentDoc( room ) ),
		};
	}
	detach( connection );
	room.connections.delete( connection );

	const rotation = room.rotation;
	if ( rotation ) {
		if ( rotation.leader === connection ) {
			abortRotation( room, 'leader_left' );
		} else {
			maybeRequestRebuild( room );
		}
	}

	if ( room.connections.size === 0 && ! room.deleteTimer ) {
		// A rotated document exists nowhere else, so keep it longer.
		const retainMs = room.generation
			? Math.max( EMPTY_ROOM_RETAIN_MS, rotationSettings.bridgeMs )
			: EMPTY_ROOM_RETAIN_MS;
		room.deleteTimer = setTimeout( () => deleteRoom( room ), retainMs );
		room.deleteTimer.unref?.();
	}
	if ( notify ) {
		connection.handlers.onClose( code );
	}
}

function deleteRoom( room: PostRoom ): void {
	room.deleteTimer = null;
	if ( room.connections.size > 0 || rooms.get( room.name ) !== room ) {
		return;
	}
	if ( room.rotation ) {
		clearTimeout( room.rotation.timer );
		room.rotation = null;
	}
	if ( room.checkTimer ) {
		clearTimeout( room.checkTimer );
	}
	dropBridge( room );
	room.snapshot = null;
	// y-websocket-server deletes a document when its last connection leaves.
	// A document made for a rotation that no connection joined is deleted here.
	const doc = docs.get( docName( room ) );
	if ( doc && doc.conns.size === 0 ) {
		docs.delete( docName( room ) );
		doc.destroy();
	}
	rooms.delete( room.name );
}

/** Close a connection that the room cannot serve. The client sees a retryable room close. */
function reject( room: PostRoom, connection: PostConnection, reason: string ): void {
	log( 'warn', 'post_room_connection_rejected', { room: room.name, reason } );
	closeConnection( room, connection, true );
}

/**
 * Close a connection that cannot follow the room to its current document.
 * Subscribing again would not help, so the client asks the user to reload,
 * and keeps the editor's content until then.
 */
function closeForReload( room: PostRoom, connection: PostConnection, reason: string ): void {
	log( 'warn', 'post_room_connection_closed_for_reload', { room: room.name, reason } );
	closeConnection( room, connection, true, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
}

function dropBridge( room: PostRoom ): void {
	if ( room.bridgeTimer ) {
		clearTimeout( room.bridgeTimer );
		room.bridgeTimer = null;
	}
	room.bridge?.destroy();
	room.bridge = null;
	room.shadow?.destroy();
	room.shadow = null;
	room.shadowInStep = false;
	room.shadowUpdates = [];
}

/** Place a connection after its generation is known or changed. */
function admit( room: PostRoom, connection: PostConnection ): void {
	const roomGeneration = room.generation;
	const generation = connection.generation;

	if ( generation === undefined ) {
		// Without a known generation, content from an older document could
		// merge into a rebuilt one.
		if ( roomGeneration !== undefined && roomGeneration > 0 ) {
			// An older client would subscribe again and again after a
			// retryable close.
			closeForReload( room, connection, 'unknown_generation_in_rotated_room' );
			return;
		}
		attach( room, connection );
		return;
	}
	if ( generation === null || roomGeneration === undefined ) {
		if ( generation !== null ) {
			room.generation = generation;
			room.generationId = connection.generationId;
		}
		attach( room, connection );
		return;
	}
	if ( generation === roomGeneration && connection.generationId === room.generationId ) {
		attach( room, connection );
		return;
	}
	if ( generation > roomGeneration && ! room.identityFixed ) {
		// The room lost its state and took an older document from its first
		// client, such as a tab that slept through a rotation.
		moveToNewerGeneration( room, connection );
		return;
	}
	// Another document: older, newer, or another rotation of the same one.
	replaceStaleClient( room, connection );
}

/**
 * Move the room to the newer document of a connection. A tab that edited the
 * older document keeps its edits until the user reloads. The others get the
 * newer document. This happens at most once for each room, and only before
 * anyone edited the room's document: a client could claim any generation.
 */
function moveToNewerGeneration( room: PostRoom, connection: PostConnection ): void {
	log( 'warn', 'post_room_newer_generation', {
		room: room.name,
		from: room.generation,
		to: connection.generation,
	} );
	if ( room.rotation ) {
		abortRotation( room, 'newer_generation' );
	}
	const displaced = attachedConnections( room );
	room.identityFixed = true;
	room.epoch += 1;
	room.generation = connection.generation as number;
	room.generationId = connection.generationId;
	room.sizeEstimate = 0;
	room.nextCheckBytes = 0;
	attach( room, connection );
	for ( const other of displaced ) {
		if ( other.edited ) {
			closeForReload( room, other, 'displaced_by_newer_generation' );
		} else {
			replaceStaleClient( room, other );
		}
	}
}

/** Whether the room's bridge carries edits of the connection's document. */
function canBridge( room: PostRoom, connection: PostConnection ): boolean {
	return (
		room.bridge !== null &&
		room.bridge.generation === connection.generation &&
		room.bridge.generationId === connection.generationId
	);
}

function replaceStaleClient( room: PostRoom, connection: PostConnection ): void {
	detach( connection );
	if ( ! connection.capable ) {
		closeForReload( room, connection, 'stale_client_cannot_rotate' );
		return;
	}
	const doc = currentDoc( room );
	if ( isEmptyDoc( doc ) || room.generation === undefined ) {
		// The client of the newer generation has not sent its document yet.
		connection.state = 'waiting';
		return;
	}
	if ( room.bridge && canBridge( room, connection ) ) {
		// Ask for the client's edits first. See `receiveBridged`.
		holdStaleClient( room, connection );
		connection.state = 'bridging';
		connection.bridgeBacklog = [];
		connection.bridgeBacklogBytes = 0;
		sendPayload( room, connection, encodeSyncStep1( room.bridge.stateVector() ) );
		const timer = setTimeout( () => {
			if ( connection.state === 'bridging' ) {
				// The client may be frozen. It subscribes again when it can.
				log( 'warn', 'stale_client_bridge_timeout', { room: room.name } );
				closeConnection( room, connection, true );
			}
		}, rotationSettings.staleClientTimeoutMs );
		timer.unref?.();
		return;
	}
	if ( connection.unsyncedEdits ) {
		closeForReload( room, connection, 'stale_client_with_unsynced_edits' );
		return;
	}
	if ( connection.edited && connection.roomInstance !== room.instance ) {
		// It synced its edits with a room that lost its state, so this room
		// may not have them.
		closeForReload( room, connection, 'stale_client_edited_elsewhere' );
		return;
	}
	holdStaleClient( room, connection );
	sendReplacement( room, connection );
}

/**
 * Tell a stale client to hold its edits, so that none leaves it after the
 * room read its document. The replacement does not have them, and the client
 * replays them on it. The room ignores the client's `held`: a stale
 * connection is not attached.
 */
function holdStaleClient( room: PostRoom, connection: PostConnection ): void {
	sendRotation( room, connection, { kind: 'hold', rotationId: 0 } );
}

/**
 * Send the room's document to a stale client.
 *
 * A client of the bridge's generation, whose edits the bridge just carried
 * over, gets the shadow instead, with the updates of the previous document
 * that it did not have as `missed`. With them, its document has the shadow's
 * content, so Gutenberg moves its undo history as for a held client. Its new
 * connection then gets the rest of the room's document through sync.
 * Otherwise the client gets the room's document, and keeps its history only
 * when Gutenberg can catch its document up.
 */
function sendReplacement( room: PostRoom, connection: PostConnection ): void {
	connection.state = 'retired';
	const withHistory = shadowReplacement( room, connection );
	connection.stateVector = null;
	sendRotation( room, connection, {
		kind: 'replace',
		rotationId: 0,
		generation: room.generation as number,
		update: withHistory?.update ?? Y.encodeStateAsUpdateV2( currentDoc( room ) ),
		missed: withHistory?.missed ?? null,
	} );
	log( 'info', 'stale_client_replaced', {
		room: room.name,
		generation: room.generation,
		with_history: withHistory !== null,
	} );
}

/** The shadow and the updates that a bridged client missed, or null. See `sendReplacement`. */
function shadowReplacement(
	room: PostRoom,
	connection: PostConnection
): { update: Uint8Array; missed: Uint8Array } | null {
	if ( ! room.bridge || ! room.shadow || ! room.shadowInStep || ! canBridge( room, connection ) ) {
		return null;
	}
	const update = Y.encodeStateAsUpdateV2( room.shadow );
	// Without the client's state vector, the client gets the whole previous
	// document, and Yjs skips what it has.
	const missed = Y.encodeStateAsUpdate( room.bridge.oldDoc, connection.stateVector ?? undefined );
	if (
		update.byteLength > MAX_ROTATION_UPDATE_BYTES ||
		missed.byteLength > MAX_ROTATION_UPDATE_BYTES
	) {
		return null;
	}
	return { update, missed };
}

/**
 * Carry a sync message of a connection of the previous generation into the
 * current document. Returns false when the room cannot.
 */
function bridgeSyncMessage(
	room: PostRoom,
	connection: PostConnection,
	payload: Uint8Array
): boolean {
	const bridge = room.bridge;
	if ( ! bridge || ! canBridge( room, connection ) ) {
		return false;
	}
	if ( changesGenerationState( bridge.oldDoc, payload ) ) {
		// Only the room sets the generation keys.
		log( 'warn', 'doc_rotation_bridge_failed', {
			room: room.name,
			reason: 'generation_state_change',
		} );
		return false;
	}
	let bytes: number;
	try {
		const decoder = decoding.createDecoder( payload );
		decoding.readVarUint( decoder );
		decoding.readVarUint( decoder );
		const update = decoding.readVarUint8Array( decoder );
		bytes = update.byteLength;
		bridge.apply( update );
	} catch ( error ) {
		// A `BridgeError` leaves the shadow's content as it was, but the
		// shadow may have new items for the part of the edit that was made,
		// then undone. Those would not undo the same way on the room's
		// document, which has changes the shadow does not, so the room never
		// gets them, and the bridge stops if there were any. Any other error
		// (a message that does not decode, an update that Yjs cannot apply,
		// or a Yjs version whose internals the bridge does not know) may have
		// left the bridge's copy out of step with the new document, so the
		// bridge carries no more edits.
		const expected = error instanceof BridgeError;
		const shadowChanged = room.shadowUpdates.length > 0;
		room.shadowUpdates = [];
		log( 'warn', 'doc_rotation_bridge_failed', {
			room: room.name,
			reason: expected ? error.message : 'unexpected_error',
		} );
		if ( expected && ! shadowChanged ) {
			// The bridge's copy of the previous document may have the edit,
			// which the shadow does not.
			room.shadowInStep = false;
		} else {
			dropBridge( room );
		}
		return false;
	}
	if ( ! forwardShadowUpdates( room ) ) {
		log( 'warn', 'doc_rotation_bridge_failed', { room: room.name, reason: 'forward_failed' } );
		dropBridge( room );
		return false;
	}
	noteGrowth( room, bytes );
	return true;
}

/** A sync message of a connection that is bridging or retired. */
function receiveBridged( room: PostRoom, connection: PostConnection, payload: Uint8Array ): void {
	if ( payload[ 1 ] === SYNC_STEP_1 ) {
		if ( connection.state === 'bridging' ) {
			// What the client has, so that it gets only what it lacks.
			connection.stateVector = readStateVector( payload );
		}
		return;
	}
	if ( ! isSyncContent( payload ) ) {
		return;
	}
	if ( connection.state === 'retired' ) {
		// Edits that left the client before it got `replace`, such as an undo.
		if ( ! bridgeSyncMessage( room, connection, payload ) && ! connection.lateUpdateDropped ) {
			// Once per connection: the client sends nothing more once it has
			// the new document.
			connection.lateUpdateDropped = true;
			log( 'warn', 'doc_rotation_late_update_dropped', { room: room.name } );
		}
		return;
	}
	if ( payload[ 1 ] !== SYNC_STEP_2 ) {
		// An update that depends on the step 2 that is on its way.
		connection.bridgeBacklog.push( payload );
		connection.bridgeBacklogBytes += payload.byteLength;
		if ( connection.bridgeBacklogBytes > MAX_ROTATION_UPDATE_BYTES ) {
			log( 'warn', 'stale_client_backlog_too_large', { room: room.name } );
			closeConnection( room, connection, true );
		}
		return;
	}
	const messages = [ payload, ...connection.bridgeBacklog ];
	connection.bridgeBacklog = [];
	connection.bridgeBacklogBytes = 0;
	for ( const message of messages ) {
		if ( ! bridgeSyncMessage( room, connection, message ) ) {
			closeForReload( room, connection, 'stale_client_not_bridged' );
			return;
		}
	}
	sendReplacement( room, connection );
}

function replaceWaitingClients( room: PostRoom ): void {
	for ( const connection of room.connections ) {
		if ( connection.state === 'waiting' ) {
			replaceStaleClient( room, connection );
		}
	}
}

// Size check.

function noteGrowth( room: PostRoom, bytes: number ): void {
	if ( rotationSettings.thresholdBytes <= 0 ) {
		return;
	}
	room.sizeEstimate += bytes;
	if ( room.sizeEstimate >= Math.max( rotationSettings.thresholdBytes, room.nextCheckBytes ) ) {
		scheduleCheck( room, rotationSettings.checkDebounceMs );
	}
}

function scheduleCheck( room: PostRoom, delayMs: number ): void {
	const now = Date.now();
	if ( ! room.checkTimer ) {
		room.checkDeadline = now + Math.max( delayMs, rotationSettings.checkMaxWaitMs );
	} else {
		clearTimeout( room.checkTimer );
	}
	const at = Math.min( now + delayMs, room.checkDeadline );
	room.checkTimer = setTimeout( () => runCheck( room ), Math.max( 0, at - now ) );
	room.checkTimer.unref?.();
}

function skip( room: PostRoom, reason: string, bytes: number ): void {
	if ( ! room.skipLogged ) {
		room.skipLogged = true;
		log( 'info', 'doc_rotation', {
			room: room.name,
			outcome: 'skipped',
			reason,
			bytes_before: bytes,
		} );
		reportRotation( {
			outcome: 'skipped',
			reason,
			durationSeconds: 0,
			bytesBefore: bytes,
			bytesAfter: bytes,
		} );
	}
}

function runCheck( room: PostRoom ): void {
	room.checkTimer = null;
	if ( rooms.get( room.name ) !== room || room.rotation ) {
		return;
	}
	const now = Date.now();
	if ( now < room.cooldownUntil ) {
		scheduleCheck( room, room.cooldownUntil - now );
		return;
	}

	const bytes = Y.encodeStateAsUpdate( currentDoc( room ) ).byteLength;
	room.sizeEstimate = bytes;
	// Measure again only after the document grew by a tenth of the threshold.
	room.nextCheckBytes = bytes + Math.ceil( rotationSettings.thresholdBytes / 10 );
	if ( room.needsSettledBytes ) {
		room.needsSettledBytes = false;
		room.settledBytes = bytes;
	}
	if ( bytes < rotationSettings.thresholdBytes ) {
		return;
	}
	// A rotation removes only history. Wait until the document doubled since
	// the last one settled, so that a room whose content is past the threshold
	// does not rotate after each cooldown.
	if ( bytes < room.settledBytes * 2 ) {
		skip( room, 'not_grown_since_last_rotation', bytes );
		return;
	}

	const connections = Array.from( room.connections );
	if ( ! connections.some( connection => connection.state === 'attached' ) ) {
		return;
	}
	if ( connections.some( connection => connection.state !== 'attached' ) ) {
		// A connection is joining or leaving. Try again later.
		room.nextCheckBytes = 0;
		scheduleCheck( room, rotationSettings.checkMaxWaitMs );
		return;
	}
	if ( connections.some( connection => ! connection.capable ) ) {
		skip( room, 'client_without_rotation', bytes );
		room.cooldownUntil = now + rotationSettings.cooldownMs;
		return;
	}
	room.skipLogged = false;
	startRotation( room, bytes );
}

// Rotation.

function startRotation( room: PostRoom, bytesBefore: number ): void {
	const leader = Array.from( room.connections ).find(
		connection => connection.state === 'attached'
	);
	if ( ! leader ) {
		return;
	}
	const id = nextRotationId;
	nextRotationId = nextRotationId >= 0xffffffff ? 1 : nextRotationId + 1;
	const timer = setTimeout( () => abortRotation( room, 'timeout' ), rotationSettings.timeoutMs );
	timer.unref?.();
	room.rotation = {
		id,
		leader,
		phase: 'holding',
		attempts: 0,
		startedAt: performance.now(),
		bytesBefore,
		timer,
	};
	for ( const connection of room.connections ) {
		if ( connection.state === 'attached' ) {
			sendHold( room, connection );
		}
	}
}

function sendHold( room: PostRoom, connection: PostConnection ): void {
	const rotation = room.rotation;
	if ( ! rotation ) {
		return;
	}
	if ( ! connection.capable ) {
		// A client that joined during the rotation cannot take part.
		abortRotation( room, 'client_without_rotation' );
		return;
	}
	connection.holdSent = true;
	connection.held = false;
	connection.holdSnapshot = Y.snapshot( currentDoc( room ) );
	sendRotation( room, connection, { kind: 'hold', rotationId: rotation.id } );
}

function attachedConnections( room: PostRoom ): PostConnection[] {
	return Array.from( room.connections ).filter( connection => connection.state === 'attached' );
}

function maybeRequestRebuild( room: PostRoom ): void {
	const rotation = room.rotation;
	if (
		! rotation ||
		rotation.phase !== 'holding' ||
		! attachedConnections( room ).every( connection => connection.held )
	) {
		return;
	}
	rotation.phase = 'rebuilding';
	rotation.attempts += 1;
	sendRotation( room, rotation.leader, { kind: 'rebuild', rotationId: rotation.id } );
}

function handleHeld( room: PostRoom, connection: PostConnection, rotationId: number ): void {
	const rotation = room.rotation;
	if ( ! rotation || rotation.id !== rotationId || ! connection.holdSent ) {
		// A late answer to a rotation that ended.
		return;
	}
	connection.held = true;
	maybeRequestRebuild( room );
}

function handleRebuilt(
	room: PostRoom,
	connection: PostConnection,
	rotationId: number,
	update: Uint8Array
): void {
	const rotation = room.rotation;
	if (
		! rotation ||
		rotation.id !== rotationId ||
		rotation.leader !== connection ||
		rotation.phase !== 'rebuilding'
	) {
		log( 'warn', 'doc_rotation_unexpected_rebuild', { room: room.name } );
		return;
	}

	const oldDoc = currentDoc( room );
	const nextGeneration = ( room.generation ?? 0 ) + 1;
	const rebuilt = new Y.Doc( { gc: true } );
	let problem: string | null;
	try {
		Y.applyUpdateV2( rebuilt, update );
		// Structs that wait for others the update does not have. Gutenberg
		// refuses such a document, so every client would fail to load it.
		problem =
			rebuilt.store.pendingStructs || rebuilt.store.pendingDs
				? 'invalid_update'
				: compareRebuilt( oldDoc, rebuilt, nextGeneration );
	} catch {
		problem = 'invalid_update';
	} finally {
		rebuilt.destroy();
	}

	if ( problem === 'content_mismatch' && rotation.attempts < MAX_REBUILD_ATTEMPTS ) {
		// An update reached the room after the leader rebuilt. The leader has
		// it now, so ask again.
		rotation.phase = 'holding';
		maybeRequestRebuild( room );
		return;
	}
	if ( problem ) {
		abortRotation( room, problem );
		return;
	}
	if ( ! attachedConnections( room ).every( other => other.held ) ) {
		// A client joined after the rebuild was requested.
		rotation.phase = 'holding';
		return;
	}
	commitRotation( room, update, nextGeneration );
}

function handleAbort( room: PostRoom, connection: PostConnection, rotationId: number ): void {
	const rotation = room.rotation;
	if ( rotation && rotation.id === rotationId && connection.holdSent ) {
		abortRotation( room, 'client_abort' );
	}
}

/** The rebuilt document, with the generation ID that the server gave it. */
function withGenerationId( update: Uint8Array, generationId: number ): Uint8Array {
	const doc = new Y.Doc();
	try {
		Y.applyUpdateV2( doc, update );
		doc.getMap( STATE_MAP_KEY ).set( GENERATION_ID_KEY, generationId );
		return Y.encodeStateAsUpdateV2( doc );
	} finally {
		doc.destroy();
	}
}

function commitRotation( room: PostRoom, update: Uint8Array, generation: number ): void {
	const rotation = room.rotation as Rotation;
	clearTimeout( rotation.timer );
	room.rotation = null;

	const previousDoc = currentDoc( room );
	const previousGeneration = room.generation ?? 0;
	const previousGenerationId = room.generationId;
	const generationId = randomId();
	const replacement = withGenerationId( update, generationId );
	const connections = attachedConnections( room );
	// Every client gets `replace` before any connection leaves the document,
	// so that no client sees a collaborator leave. See the awareness states
	// that Gutenberg carries to the new document.
	for ( const connection of connections ) {
		sendRotation( room, connection, {
			kind: 'replace',
			rotationId: rotation.id,
			generation,
			update: replacement,
			missed: missedUpdates( previousDoc, rotation, connection ),
		} );
	}
	for ( const connection of connections ) {
		connection.holdSent = false;
		connection.held = false;
		connection.holdSnapshot = null;
		detach( connection );
		connection.state = 'retired';
		// It synced with the previous document, whatever it said before.
		connection.generation = previousGeneration;
		connection.generationId = previousGenerationId;
	}

	room.epoch += 1;
	room.generation = generation;
	room.generationId = generationId;
	room.identityFixed = true;
	const doc = currentDoc( room );
	Y.applyUpdateV2( doc, replacement );
	startBridge( room, previousDoc, replacement, previousGeneration, previousGenerationId );
	const name = docName( room );
	setTimeout( () => {
		const orphan = docs.get( name );
		if (
			orphan &&
			orphan.conns.size === 0 &&
			( rooms.get( room.name ) !== room || docName( room ) !== name )
		) {
			docs.delete( name );
			orphan.destroy();
		}
	}, ORPHAN_DOC_TIMEOUT ).unref?.();

	const bytesAfter = Y.encodeStateAsUpdate( doc ).byteLength;
	finishRotation( room, rotation, 'rotated', 'ok', bytesAfter );
	room.settledBytes = bytesAfter;
	room.needsSettledBytes = true;
	room.sizeEstimate = bytesAfter;
	room.nextCheckBytes = 0;
	room.skipLogged = false;
}

/**
 * The updates that a held client did not get, which the rebuilt document has.
 * The client merges its held edits with them before it applies them to the
 * rebuilt document, which would otherwise undo them.
 */
function missedUpdates(
	doc: Y.Doc,
	rotation: Rotation,
	connection: PostConnection
): Uint8Array | null {
	// The leader gets every update while it holds.
	if ( connection === rotation.leader || ! connection.holdSnapshot ) {
		return null;
	}
	// An update always has the whole delete set. A deletion does not change
	// the state vector, so compare the delete sets too.
	if ( Y.equalSnapshots( connection.holdSnapshot, Y.snapshot( doc ) ) ) {
		return null;
	}
	return Y.encodeStateAsUpdate( doc, Y.encodeStateVector( connection.holdSnapshot.sv ) );
}

/**
 * Keep the previous generation for `bridgeMs`. The bridge makes the edits of
 * that generation on the shadow, a copy of the rebuilt document, and each of
 * the shadow's changes is applied to the room's document as a Yjs update.
 */
function startBridge(
	room: PostRoom,
	previousDoc: Y.Doc,
	replacement: Uint8Array,
	generation: number,
	generationId: number
): void {
	dropBridge( room );
	if ( rotationSettings.bridgeMs === 0 ) {
		return;
	}
	const shadow = new Y.Doc();
	Y.applyUpdateV2( shadow, replacement );
	try {
		room.bridge = new GenerationBridge( previousDoc, shadow, generation, generationId );
	} catch ( error ) {
		shadow.destroy();
		// Stale clients then keep their unsynced edits by reloading.
		log( 'warn', 'doc_rotation_bridge_unavailable', {
			room: room.name,
			reason: error instanceof BridgeError ? error.message : 'unexpected_error',
		} );
		return;
	}
	room.shadow = shadow;
	room.shadowInStep = true;
	room.shadowUpdates = [];
	// Only the bridge changes the shadow. See `bridgeSyncMessage`.
	shadow.on( 'update', ( update: Uint8Array ) => room.shadowUpdates.push( update ) );
	log( 'info', 'doc_rotation_bridge_started', {
		room: room.name,
		bridge_seconds: rotationSettings.bridgeMs / 1000,
		shadow_bytes: replacement.byteLength,
	} );
	room.bridgeTimer = setTimeout( () => dropBridge( room ), rotationSettings.bridgeMs );
	room.bridgeTimer.unref?.();
}

/**
 * Apply the changes that the bridge made on the shadow for one edit to the
 * room's document, which has every item of the shadow. The bridge refuses an
 * edit that would change the generation keys before it reaches the shadow, so
 * this check only keeps the room's document safe if that ever changes.
 * Returns false when the room's document did not take them.
 */
function forwardShadowUpdates( room: PostRoom ): boolean {
	const updates = room.shadowUpdates;
	room.shadowUpdates = [];
	if ( updates.length === 0 ) {
		return true;
	}
	const update = Y.mergeUpdates( updates );
	const doc = currentDoc( room );
	const hadPending = doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
	if ( changesGenerationState( doc, encodeSyncUpdate( update ) ) ) {
		return false;
	}
	Y.applyUpdate( doc, update );
	return hadPending || ( doc.store.pendingStructs === null && doc.store.pendingDs === null );
}

function abortRotation( room: PostRoom, reason: string ): void {
	const rotation = room.rotation;
	if ( ! rotation ) {
		return;
	}
	clearTimeout( rotation.timer );
	room.rotation = null;
	const doc = currentDoc( room );
	for ( const connection of room.connections ) {
		if ( ! connection.holdSent ) {
			continue;
		}
		// The updates that the room held back from this connection.
		const missed =
			connection.state === 'attached' ? missedUpdates( doc, rotation, connection ) : null;
		if ( missed ) {
			sendPayload( room, connection, encodeSyncUpdate( missed ) );
		}
		connection.holdSent = false;
		connection.held = false;
		connection.holdSnapshot = null;
		if ( connection.state === 'attached' ) {
			sendRotation( room, connection, { kind: 'release', rotationId: rotation.id } );
		}
	}
	const bytes = Y.encodeStateAsUpdate( doc ).byteLength;
	finishRotation( room, rotation, 'aborted', reason, bytes );
}

function finishRotation(
	room: PostRoom,
	rotation: Rotation,
	outcome: RotationOutcome,
	reason: string,
	bytesAfter: number
): void {
	room.cooldownUntil = Date.now() + rotationSettings.cooldownMs;
	const durationSeconds = ( performance.now() - rotation.startedAt ) / 1000;
	log( outcome === 'rotated' ? 'info' : 'warn', 'doc_rotation', {
		room: room.name,
		outcome,
		reason,
		generation: room.generation,
		connections: room.connections.size,
		attempts: rotation.attempts,
		bytes_before: rotation.bytesBefore,
		bytes_after: bytesAfter,
		duration_ms: Math.round( durationSeconds * 1000 ),
	} );
	reportRotation( {
		outcome,
		reason,
		durationSeconds,
		bytesBefore: rotation.bytesBefore,
		bytesAfter,
	} );
}

// Content comparison of the room's document and a rebuilt one.

function mapsEqual( a: Y.Map< unknown >, b: Y.Map< unknown > ): boolean {
	if ( a.size !== b.size ) {
		return false;
	}
	for ( const [ key, value ] of a.entries() ) {
		if ( ! b.has( key ) || ! valuesEqual( value, b.get( key ) ) ) {
			return false;
		}
	}
	return true;
}

function arraysEqual( a: Y.Array< unknown >, b: Y.Array< unknown > ): boolean {
	if ( a.length !== b.length ) {
		return false;
	}
	const right = b.toArray();
	return a.toArray().every( ( value, index ) => valuesEqual( value, right[ index ] ) );
}

function bytesEqual( a: Uint8Array, b: Uint8Array ): boolean {
	return a.length === b.length && a.every( ( byte, index ) => byte === b[ index ] );
}

function textsEqual( a: unknown, b: unknown ): boolean {
	// The rebuild does not copy XML types, so a room never has a matching one.
	if ( a instanceof Y.XmlText || b instanceof Y.XmlText ) {
		return false;
	}
	return (
		a instanceof Y.Text &&
		b instanceof Y.Text &&
		JSON.stringify( a.toDelta() ) === JSON.stringify( b.toDelta() )
	);
}

function valuesEqual( a: unknown, b: unknown ): boolean {
	if ( a instanceof Y.Map || b instanceof Y.Map ) {
		return a instanceof Y.Map && b instanceof Y.Map && mapsEqual( a, b );
	}
	if ( a instanceof Y.Array || b instanceof Y.Array ) {
		return a instanceof Y.Array && b instanceof Y.Array && arraysEqual( a, b );
	}
	if ( a instanceof Y.Text || b instanceof Y.Text ) {
		return textsEqual( a, b );
	}
	if ( a instanceof Y.AbstractType || b instanceof Y.AbstractType ) {
		return false;
	}
	if ( a instanceof Uint8Array || b instanceof Uint8Array ) {
		return a instanceof Uint8Array && b instanceof Uint8Array && bytesEqual( a, b );
	}
	return JSON.stringify( a ) === JSON.stringify( b );
}

/**
 * Check a rebuilt document against the room's. Returns null when the rebuilt
 * one has the same content and the next generation, otherwise the problem.
 */
function compareRebuilt( oldDoc: Y.Doc, rebuilt: Y.Doc, generation: number ): string | null {
	const roots = [ RECORD_MAP_KEY, STATE_MAP_KEY ];
	if ( Array.from( rebuilt.share.keys() ).some( key => ! roots.includes( key ) ) ) {
		return 'unexpected_root';
	}
	if ( Array.from( oldDoc.share.keys() ).some( key => ! roots.includes( key ) ) ) {
		return 'unsupported_room_document';
	}
	const rebuiltState = rebuilt.getMap( STATE_MAP_KEY );
	if ( rebuiltState.get( GENERATION_KEY ) !== generation ) {
		return 'wrong_generation';
	}
	if ( ! valuesEqual( oldDoc.getMap( RECORD_MAP_KEY ), rebuilt.getMap( RECORD_MAP_KEY ) ) ) {
		return 'content_mismatch';
	}
	const oldState = oldDoc.getMap( STATE_MAP_KEY );
	const keys = new Set( [ ...oldState.keys(), ...rebuiltState.keys() ] );
	keys.delete( GENERATION_KEY );
	keys.delete( GENERATION_ID_KEY );
	for ( const key of keys ) {
		if ( ! valuesEqual( oldState.get( key ), rebuiltState.get( key ) ) ) {
			return 'content_mismatch';
		}
	}
	return null;
}

// Connection entry point.

function handleRotationMessage(
	room: PostRoom,
	connection: PostConnection,
	payload: Uint8Array
): void {
	const message = decodeClientRotationMessage( payload );
	switch ( message.kind ) {
		case 'hello': {
			if ( connection.state === 'retired' || connection.state === 'bridging' ) {
				return;
			}
			connection.unsyncedEdits = message.unsyncedEdits;
			connection.edited = message.edited;
			connection.roomInstance = message.roomInstance;
			const capable = message.capabilities === CAPABILITY_ROTATION;
			const changed =
				connection.state === 'pending' ||
				connection.generation !== message.generation ||
				connection.generationId !== message.generationId ||
				connection.capable !== capable;
			connection.capable = capable;
			connection.generation = message.generation;
			connection.generationId = message.generationId;
			if ( changed ) {
				if ( room.rotation && connection.holdSent && ! capable ) {
					abortRotation( room, 'client_without_rotation' );
				}
				admit( room, connection );
			}
			return;
		}
		case 'held':
			if ( connection.state === 'attached' ) {
				handleHeld( room, connection, message.rotationId );
			}
			return;
		case 'rebuilt':
			if ( connection.state === 'attached' ) {
				handleRebuilt( room, connection, message.rotationId, message.update );
			}
			return;
		case 'abort':
			handleAbort( room, connection, message.rotationId );
	}
}

/**
 * Whether a sync message would change the room document's generation keys,
 * which only the server writes. Reads the update without applying it: new
 * items that set a key of the state map, and deletions of the current value.
 * A message that cannot be decoded changes nothing here; y-websocket-server
 * handles it. One that decodes but cannot be checked is refused.
 */
function changesGenerationState( doc: Y.Doc, payload: Uint8Array ): boolean {
	let decoded: ReturnType< typeof Y.decodeUpdate >;
	try {
		const decoder = decoding.createDecoder( payload );
		decoding.readVarUint( decoder );
		decoding.readVarUint( decoder );
		decoded = Y.decodeUpdate( decoding.readVarUint8Array( decoder ) );
	} catch {
		return false;
	}
	const state = doc.share.get( STATE_MAP_KEY );
	// The current value of each key, which a deletion must not reach.
	for ( const key of PROTECTED_STATE_KEYS ) {
		const item = state?._map.get( key );
		const ranges = item ? decoded.ds.clients.get( item.id.client ) : undefined;
		if (
			item &&
			! item.deleted &&
			ranges?.some(
				range => range.clock <= item.id.clock && item.id.clock < range.clock + range.len
			)
		) {
			return true;
		}
	}
	// New items, whose parent and key come from the item they follow when the
	// update leaves them out. That item is in the update or in the document.
	const updateItems = new Map< string, Y.Item >();
	for ( const struct of decoded.structs ) {
		if ( struct instanceof Y.Item ) {
			updateItems.set( `${ struct.id.client }:${ struct.id.clock }`, struct );
		}
	}
	// The key of each item seen so far. An update can chain thousands of items,
	// each following the one before, so the walk is a loop that reads each
	// item once.
	const keys = new Map< Y.Item, string | null >();
	const keyOf = ( start: Y.Item ): string | null => {
		const chain: Y.Item[] = [];
		let item: Y.Item | null = start;
		let key: string | null = null;
		while ( item ) {
			const known = keys.get( item );
			if ( known !== undefined ) {
				key = known;
				break;
			}
			chain.push( item );
			if ( typeof item.parent === 'string' ) {
				key = item.parent === STATE_MAP_KEY ? item.parentSub : null;
				break;
			}
			if ( item.parent instanceof Y.AbstractType ) {
				key = item.parent === state ? item.parentSub : null;
				break;
			}
			const origin: Y.ID | null = item.origin ?? item.rightOrigin;
			if ( item.parent !== null || origin === null || chain.length > updateItems.size ) {
				// A nested type, an item without a known place, or a cycle.
				break;
			}
			const inUpdate = updateItems.get( `${ origin.client }:${ origin.clock }` );
			if ( inUpdate ) {
				item = inUpdate;
			} else if ( origin.clock < Y.getState( doc.store, origin.client ) ) {
				const struct = Y.getItem( doc.store, origin );
				item = struct instanceof Y.Item ? struct : null;
			} else {
				item = null;
			}
		}
		for ( const visited of chain ) {
			keys.set( visited, key );
		}
		return key;
	};
	try {
		return decoded.structs.some(
			struct =>
				struct instanceof Y.Item &&
				// Items that the room already has change nothing.
				struct.id.clock >= Y.getState( doc.store, struct.id.client ) &&
				PROTECTED_STATE_KEYS.has( keyOf( struct ) ?? '' )
		);
	} catch {
		// Refuse what this check cannot read, rather than end the room worker.
		return true;
	}
}

function receive( room: PostRoom, connection: PostConnection, payload: Uint8Array ): void {
	if ( connection.state === 'closed' ) {
		return;
	}
	if ( isRotationPayload( payload ) ) {
		try {
			handleRotationMessage( room, connection, payload );
		} catch ( error ) {
			if ( ! ( error instanceof RotationProtocolError ) ) {
				throw error;
			}
			reject( room, connection, 'malformed_rotation_message' );
		}
		return;
	}

	if ( connection.state === 'pending' ) {
		// An older client sends no hello.
		connection.capable = false;
		admit( room, connection );
	}
	if (
		( connection.state === 'bridging' || connection.state === 'retired' ) &&
		payload[ 0 ] === 0
	) {
		receiveBridged( room, connection, payload );
		return;
	}
	if ( connection.state !== 'attached' || ! connection.socket ) {
		return;
	}

	const doc = currentDoc( room );
	const wasEmpty = isEmptyDoc( doc );
	// The first client's document fills an empty room, generation keys and all.
	if ( isSyncContent( payload ) && ! wasEmpty && changesGenerationState( doc, payload ) ) {
		closeForReload( room, connection, 'generation_state_change' );
		return;
	}
	if ( payload[ 0 ] === 0 && payload[ 1 ] === 2 ) {
		// A sync update carries the client's own edits. A sync step 2, such as
		// a tab's document that fills the room after a restart, does not.
		connection.edited = true;
		room.identityFixed = true;
	}
	connection.socket.emit( 'message', payload, true );
	if ( isSyncContent( payload ) ) {
		noteGrowth( room, payload.byteLength );
		if ( wasEmpty && ! isEmptyDoc( doc ) ) {
			replaceWaitingClients( room );
		}
	}
}

/** Create one connection to a post room. */
export function createPostRoomConnection(
	roomName: string,
	handlers: RoomConnectionHandlers
): RoomConnection {
	const room = getRoom( roomName );
	const connection: PostConnection = {
		handlers,
		state: 'pending',
		capable: false,
		generation: undefined,
		generationId: 0,
		edited: false,
		roomInstance: 0,
		socket: null,
		holdSent: false,
		held: false,
		holdSnapshot: null,
		unsyncedEdits: false,
		bridgeBacklog: [],
		bridgeBacklogBytes: 0,
		lateUpdateDropped: false,
		stateVector: null,
	};
	room.connections.add( connection );

	const measure = ( work: () => void, onDone?: RoomWorkCallback ): void => {
		const connectionsBefore = room.connections.size;
		const startTime = performance.now();
		work();
		onDone?.( {
			durationSeconds: ( performance.now() - startTime ) / 1000,
			roomConnections: Math.max( connectionsBefore, room.connections.size ),
		} );
	};

	return {
		// The room waits for the client's first message, which tells its generation.
		open: onDone => measure( () => undefined, onDone ),
		receive: ( payload, onDone ) => measure( () => receive( room, connection, payload ), onDone ),
		close: onDone => measure( () => closeConnection( room, connection, true ), onDone ),
	};
}
