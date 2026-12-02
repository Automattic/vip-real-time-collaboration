/**
 * Collection rooms: a workaround for documents that grew without bound.
 *
 * The problem. Before WordPress/gutenberg#87702, each editor session wrote
 * `state.version` to each Yjs document that it opened. Each write added one
 * client ID and one deleted item that Yjs can never remove. A collection
 * document is shared by all editor sessions of a site, so on an active site
 * the room never became empty and the document never stopped growing. Tabs
 * that are still open hold the large document in memory. With the normal Yjs
 * handshake, one such tab uploads the full history again to a new server
 * document, and the server then sends it to each tab that joins.
 *
 * What a collection document is for. It has one purpose: when a tab saves a
 * record, it writes `state.savedAt`, and the other tabs see the change and
 * fetch the collection again. Only saves that occur after a tab joins have a
 * use. The history of the document has no use.
 *
 * The approach. For a collection room, the server is the only writer of the
 * document, and it never reads the document of a tab:
 *
 * 1. The server does not send sync step 1. A tab uploads its history only as
 *    a reply to that message, so no tab uploads its history.
 * 2. The server does not read the state vector in a tab's sync step 1. It
 *    replies with its full document, which is about 60 bytes.
 * 3. The server does not apply an update from a tab. A Yjs update depends on
 *    the earlier items of the tab that wrote it, and the server does not have
 *    those items, so Yjs would hold the update as pending and relay nothing.
 *    The server reads the save timestamp from the update and writes it to
 *    `state.savedAt` in its own document. It skips the tab that saved so
 *    that tab does not refetch its own save. Each other tab gets the full
 *    server document, including any server writes it missed on its own saves.
 * 4. The server gives each new document a client ID that is above 2^32 and
 *    above the ID of each earlier document. Yjs uses the client ID to order
 *    competing writes to one map key, and the highest ID wins. Tabs use
 *    random IDs below 2^32. Thus the server's value replaces the value in a
 *    tab's old history, and the value from a document that a tab kept across
 *    a server restart.
 *
 * The result. The server document has one client ID and stays near 60 bytes.
 * A tab with a large document keeps it in memory until the tab closes, but
 * the tab can no longer send it to the server or to other tabs. No tab has to
 * reload.
 */

import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

// y-websocket message types, and the sync message types inside a sync message.
const MESSAGE_SYNC = 0;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

// An awareness message that contains zero clients. A tab applies it as a no-op.
const KEEPALIVE_MESSAGE = Uint8Array.of( 1, 1, 0 );
const KEEPALIVE_INTERVAL_MS = 15_000;

// A save update holds two small items and is below 100 bytes.
const MAX_SAVE_UPDATE_BYTES = 1024;

// `Date.now()` is above this value. A Yjs 13 client ID and the old `version`
// marker (the number 1) are below it.
const MIN_SAVE_TIMESTAMP = 2 ** 32;

// Room names are `site-{blogId}/{entityKind}/{entityName}-{objectId}`. The
// object ID of a collection is `collection`.
const COLLECTION_ROOM_PATTERN = /^site-\d+\/.+-collection$/;

/** The socket methods that a collection room uses. `RoomWebSocket` has them. */
interface CollectionSocket {
	on( event: string, listener: ( ...args: unknown[] ) => void ): unknown;
	send(
		data: Uint8Array,
		options: { binary?: boolean },
		callback?: ( error?: Error ) => void
	): void;
	close(): void;
}

interface CollectionRoom {
	doc: Y.Doc;
	sockets: Set< CollectionSocket >;
	keepalive: ReturnType< typeof setInterval >;
}

// A room worker holds its own copy of this state. That is correct, because one
// worker holds a room for all of its connections.
const rooms = new Map< string, CollectionRoom >();
let lastServerClientId = 0;

export function isCollectionRoom( room: string ): boolean {
	return COLLECTION_ROOM_PATTERN.test( room );
}

function encodeSyncMessage( syncType: number, payload: Uint8Array ): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, MESSAGE_SYNC );
	encoding.writeVarUint( encoder, syncType );
	encoding.writeVarUint8Array( encoder, payload );
	return encoding.toUint8Array( encoder );
}

/**
 * Read the save timestamp from a sync update message of a tab.
 *
 * A save writes `Date.now()` to `state.savedAt` and the client ID of the tab
 * to `state.savedBy`. An update without a timestamp is not a save. The usual
 * case is the `version` marker that an unpatched tab writes after it connects.
 * If the server relayed that marker as a save, each tab in the room would
 * fetch the collection each time an unpatched tab opened it.
 */
function readSaveTimestamp( message: Uint8Array ): number | null {
	try {
		const decoder = decoding.createDecoder( message );
		decoding.readVarUint( decoder ); // Message type.
		decoding.readVarUint( decoder ); // Sync message type.
		const { structs } = Y.decodeUpdate( decoding.readVarUint8Array( decoder ) );
		for ( const struct of structs ) {
			const values: unknown[] = struct instanceof Y.Item ? struct.content.getContent() : [];
			for ( const value of values ) {
				if ( Number.isSafeInteger( value ) && ( value as number ) >= MIN_SAVE_TIMESTAMP ) {
					return value as number;
				}
			}
		}
	} catch {
		// A malformed update is not a save.
	}
	return null;
}

/**
 * Add a socket to a collection room. The room backend calls this in place of
 * `setupWSConnection` from y-websocket-server. See the file comment for the reasons.
 */
export function setupCollectionConnection( socket: CollectionSocket, roomName: string ): void {
	const send = ( target: CollectionSocket, message: Uint8Array ): void => {
		try {
			target.send( message, { binary: true }, error => {
				if ( error ) {
					target.close();
				}
			} );
		} catch {
			target.close();
		}
	};

	let room = rooms.get( roomName );
	if ( ! room ) {
		const doc = new Y.Doc();
		// A tab can keep the items of an earlier document of this room, for example
		// across a server restart. The time gives a higher ID to each later document.
		lastServerClientId = Math.max( Date.now(), lastServerClientId + 1 );
		doc.clientID = lastServerClientId;

		const sockets: CollectionRoom[ 'sockets' ] = new Set();

		// The y-websocket client closes a connection that receives no message for 30
		// seconds. The normal path satisfies it with awareness broadcasts, which this
		// room does not relay, so the server sends a keepalive message.
		const keepalive = setInterval( () => {
			sockets.forEach( target => send( target, KEEPALIVE_MESSAGE ) );
		}, KEEPALIVE_INTERVAL_MS );

		room = { doc, sockets, keepalive };
		rooms.set( roomName, room );
	}

	const { doc, sockets } = room;
	sockets.add( socket );

	socket.on( 'close', () => {
		sockets.delete( socket );
		if ( sockets.size === 0 && rooms.get( roomName ) === room ) {
			clearInterval( room.keepalive );
			rooms.delete( roomName );
			doc.destroy();
		}
	} );

	socket.on( 'message', ( message: unknown ) => {
		if ( ! ( message instanceof Uint8Array ) || ! sockets.has( socket ) ) {
			return;
		}

		// Each type fits in one byte. Awareness (type 1) is not used for collections.
		const [ messageType, syncType ] = message;
		if ( messageType !== MESSAGE_SYNC ) {
			return;
		}

		if ( syncType === SYNC_STEP1 ) {
			// The state vector of a tab with old history is large. Do not decode it.
			send( socket, encodeSyncMessage( SYNC_STEP2, Y.encodeStateAsUpdate( doc ) ) );
			return;
		}

		// A sync step 2 from a tab is an upload of its history. Ignore it.
		if ( syncType !== SYNC_UPDATE || message.byteLength > MAX_SAVE_UPDATE_BYTES ) {
			return;
		}

		const savedAt = readSaveTimestamp( message );
		if ( savedAt !== null ) {
			doc.getMap( 'state' ).set( 'savedAt', savedAt );
			const update = encodeSyncMessage( SYNC_UPDATE, Y.encodeStateAsUpdate( doc ) );
			for ( const target of sockets ) {
				if ( target !== socket ) {
					send( target, update );
				}
			}
		}
	} );
}
