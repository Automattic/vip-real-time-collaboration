import { docs, getYDoc, setupWSConnection } from '@y/websocket-server/utils';

import { isCollectionRoom, setupCollectionConnection } from './collection-room';
import {
	DOCUMENT_MEASURE_INTERVAL_BYTES,
	DOCUMENT_RESET_COOLDOWN,
	DOCUMENT_RESET_HOLD_TIME,
	DOCUMENT_RESET_MIN_RATIO,
	MAX_DOCUMENT_BYTES,
} from './config';
import {
	applyHeldDocument,
	watchDocumentSize,
	type DocumentSizeEvent,
	type DocumentSizeLimits,
} from './document-reset';
import { encodeMessage } from './protocol';
import { RoomWebSocket } from './room-websocket';

import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';

/** The cost of one operation on a room connection. */
export interface RoomWorkResult {
	durationSeconds: number;
	/** The larger connection count of the room from before and after the operation. */
	roomConnections: number;
}

export type RoomWorkCallback = ( result: RoomWorkResult ) => void;

/** One encoded multiplex `data` message for a client. A fan-out gives the same object to each connection of a room. */
export interface RoomFrame {
	data: Uint8Array;
	/** The payload size, when the payload is a sync step 2 reply. */
	syncReplyBytes?: number;
}

/** Why the room closed a connection. Without a reason, the client can join the room again. */
export type RoomCloseReason = 'document_reset';

export interface RoomConnectionHandlers {
	/** Send one frame to the client. */
	send: ( frame: RoomFrame, callback?: ( error?: Error ) => void ) => void;
	/**
	 * The connection closed, either through `close()` or because the room closed it.
	 * `reason` is set when the server reset the document of the room.
	 */
	onClose: ( reason?: RoomCloseReason ) => void;
	/**
	 * Stop and restart reading from the client. A backend that falls behind
	 * calls `pause`, and it calls `resume` one time for each `pause`.
	 */
	pause: () => void;
	resume: () => void;
}

/**
 * One client's connection to one room. Each method reports the cost of its
 * room work to `onDone`. A backend that holds the room in this thread calls
 * `onDone` before the method returns. A backend that holds the room in
 * another thread calls it later.
 */
export interface RoomConnection {
	/** Join the room. The room replies with sync step 1. */
	open( onDone?: RoomWorkCallback ): void;
	/** Deliver one y-websocket payload from the client. */
	receive( payload: Uint8Array, onDone?: RoomWorkCallback ): void;
	close( onDone?: RoomWorkCallback ): void;
}

/** Holds the Yjs documents and runs the y-websocket protocol for each room. */
export interface RoomBackend {
	createConnection( room: string, handlers: RoomConnectionHandlers ): RoomConnection;
	/** False while the backend cannot yet serve rooms. A backend without this method is always ready. */
	isReady?(): boolean;
	/** Resolves when the backend has no room work pending, or after `timeout` milliseconds. */
	drain?( timeout: number ): Promise< void >;
}

function roomConnectionCount( room: string ): number {
	return docs.get( room )?.conns.size ?? 0;
}

// y-websocket-server broadcasts by passing the same payload object to each
// connection of a room. Keeping the frame of each payload object encodes one
// broadcast one time. The entry goes away with the payload.
const frames = new WeakMap< Uint8Array, { room: string; frame: RoomFrame } >();

function encodeFrame( room: string, payload: Uint8Array ): RoomFrame {
	const cached = frames.get( payload );
	if ( cached?.room === room ) {
		return cached.frame;
	}
	const frame: RoomFrame = { data: encodeMessage( { type: 'data', room, payload } ) };
	// A y-websocket sync message starts with byte 0, and sync step 2 has type 1.
	// The server sends sync step 2 only in reply to a client's sync step 1.
	if ( payload[ 0 ] === 0 && payload[ 1 ] === 1 ) {
		frame.syncReplyBytes = payload.byteLength;
	}
	frames.set( payload, { room, frame } );
	return frame;
}

let documentSizeLimits: DocumentSizeLimits = {
	maxBytes: MAX_DOCUMENT_BYTES,
	minRatio: DOCUMENT_RESET_MIN_RATIO,
	cooldown: DOCUMENT_RESET_COOLDOWN,
	measureIntervalBytes: DOCUMENT_MEASURE_INTERVAL_BYTES,
	holdTime: DOCUMENT_RESET_HOLD_TIME,
};
let documentSizeListener: ( ( event: DocumentSizeEvent ) => void ) | undefined;

/** Change the limits for documents that the local backend creates after this call. */
export function setDocumentSizeLimits( limits: Partial< DocumentSizeLimits > ): void {
	documentSizeLimits = { ...documentSizeLimits, ...limits };
}

/**
 * Set the function that gets each document measurement. The main thread
 * records metrics. A room worker sends the measurement to the main thread.
 */
export function setDocumentSizeListener(
	listener: ( ( event: DocumentSizeEvent ) => void ) | undefined
): void {
	documentSizeListener = listener;
}

type SharedDoc = NonNullable< ReturnType< typeof docs.get > >;

const watchedDocs = new WeakSet< SharedDoc >();
const resetSockets = new WeakSet< object >();

/**
 * Close each connection of a room with the reset reason and destroy the
 * document. `document-reset.ts` already holds the clean document. The first
 * client that joins the room again gets it. See `openDocument`.
 */
function resetDocument( room: string, doc: SharedDoc ): void {
	const sockets = Array.from( doc.conns.keys() ) as Array< { close: () => void } >;
	for ( const socket of sockets ) {
		resetSockets.add( socket );
	}
	for ( const socket of sockets ) {
		socket.close();
	}
	// y-websocket-server removes a document when its last connection closes, but
	// only when a persistence provider is set. Do not depend on that.
	if ( docs.get( room ) === doc ) {
		docs.delete( room );
	}
	doc.destroy();
}

/**
 * Create the document of a room before its first client joins, and give it
 * the clean document that the server holds after a reset. The client then
 * syncs with the clean document, and it sends only what that document lacks.
 */
function openDocument( room: string ): void {
	if ( ! docs.has( room ) ) {
		applyHeldDocument( room, getYDoc( room ) );
	}
}

function watchDocument( room: string ): void {
	const doc = docs.get( room );
	if ( ! doc || watchedDocs.has( doc ) ) {
		return;
	}
	watchedDocs.add( doc );
	watchDocumentSize(
		doc,
		room,
		documentSizeLimits,
		() => doc.conns.size,
		event => {
			documentSizeListener?.( event );
			if ( event.reset ) {
				resetDocument( room, doc );
			}
		}
	);
}

/** Holds each room in the calling thread. */
export const localRoomBackend: RoomBackend = {
	createConnection( room, { send, onClose } ) {
		const roomSocket = new RoomWebSocket( ( payload, callback ) => {
			send( encodeFrame( room, payload ), callback );
		} );
		roomSocket.once( 'close', () => {
			if ( resetSockets.has( roomSocket ) ) {
				onClose( 'document_reset' );
			} else {
				onClose();
			}
		} );

		const measure = ( work: () => void, onDone?: RoomWorkCallback ): void => {
			const connectionsBefore = roomConnectionCount( room );
			const startTime = performance.now();
			work();
			onDone?.( {
				durationSeconds: ( performance.now() - startTime ) / 1000,
				roomConnections: Math.max( connectionsBefore, roomConnectionCount( room ) ),
			} );
		};

		return {
			open: onDone =>
				measure( () => {
					// A collection room does not use y-websocket-server. See `collection-room.ts`.
					if ( isCollectionRoom( room ) ) {
						setupCollectionConnection( roomSocket, room );
						return;
					}
					openDocument( room );
					// `setupWSConnection` reads the request only when no document name is given.
					setupWSConnection( roomSocket as unknown as WebSocket, {} as IncomingMessage, {
						docName: room,
					} );
					watchDocument( room );
				}, onDone ),
			receive: ( payload, onDone ) =>
				measure( () => {
					roomSocket.emit( 'message', payload, true );
				}, onDone ),
			close: onDone => measure( () => roomSocket.close(), onDone ),
		};
	},
};
