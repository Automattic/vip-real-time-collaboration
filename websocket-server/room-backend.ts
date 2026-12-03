import { docs, setupWSConnection } from '@y/websocket-server/utils';

import { isCollectionRoom, setupCollectionConnection } from './collection-room';
import { createPostRoomConnection } from './post-room';
import { encodeFrame } from './room-frame';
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

export interface RoomConnectionHandlers {
	/** Send one frame to the client. */
	send: ( frame: RoomFrame, callback?: ( error?: Error ) => void ) => void;
	/**
	 * The connection closed, either through `close()` or because the room
	 * closed it. A room that closes a connection for good gives the close code
	 * for the client. Without a code, the client subscribes again.
	 */
	onClose: ( code?: number ) => void;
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

/** Post rooms can rotate their document. See `post-room.ts`. Collection rooms cannot. */
function isPostRoom( room: string ): boolean {
	return /^site-\d+\/postType\/[^/]+-\d+$/.test( room );
}

/** Holds each room in the calling thread. */
export const localRoomBackend: RoomBackend = {
	createConnection( room, handlers ) {
		if ( isPostRoom( room ) ) {
			return createPostRoomConnection( room, handlers );
		}
		const { send, onClose } = handlers;
		const roomSocket = new RoomWebSocket( ( payload, callback ) => {
			send( encodeFrame( room, payload ), callback );
		} );
		// The close event carries the code of the WebSocket close, not a room close code.
		roomSocket.once( 'close', () => onClose() );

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
					// `setupWSConnection` reads the request only when no document name is given.
					setupWSConnection( roomSocket as unknown as WebSocket, {} as IncomingMessage, {
						docName: room,
					} );
				}, onDone ),
			receive: ( payload, onDone ) =>
				measure( () => {
					roomSocket.emit( 'message', payload, true );
				}, onDone ),
			close: onDone => measure( () => roomSocket.close(), onDone ),
		};
	},
};
