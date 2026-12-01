import { docs, setupWSConnection } from '@y/websocket-server/utils';

import { RoomWebSocket, type RoomSender } from './room-websocket';

import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';

/** The cost of one operation on a room connection. */
export interface RoomWorkResult {
	durationSeconds: number;
	/** The larger connection count of the room from before and after the operation. */
	roomConnections: number;
}

export type RoomWorkCallback = ( result: RoomWorkResult ) => void;

export interface RoomConnectionHandlers {
	/** Send one y-websocket payload to the client. */
	send: RoomSender;
	/** The connection closed, either through `close()` or because the room closed it. */
	onClose: () => void;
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
	/** False when the backend cannot serve its rooms. A backend without this method is always healthy. */
	isHealthy?(): boolean;
}

function roomConnectionCount( room: string ): number {
	return docs.get( room )?.conns.size ?? 0;
}

/** Holds each room in the calling thread. */
export const localRoomBackend: RoomBackend = {
	createConnection( room, { send, onClose } ) {
		const roomSocket = new RoomWebSocket( send );
		roomSocket.once( 'close', onClose );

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
