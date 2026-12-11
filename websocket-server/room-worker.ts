/**
 * Worker thread entry point. Holds the Yjs documents for the rooms that the
 * main thread assigns to this worker. See `worker-room-backend.ts` for the
 * main-thread side.
 */

import { setPersistence } from '@y/websocket-server/utils';
import { parentPort, workerData } from 'node:worker_threads';

import { NoopPersistenceProvider } from './noop-persistence-provider';
import {
	localRoomBackend,
	setDocumentSizeLimits,
	setDocumentSizeListener,
	type RoomConnection,
	type RoomFrame,
	type RoomWorkResult,
} from './room-backend';

import type { DocumentSizeEvent, DocumentSizeLimits } from './document-reset';

/** `id` names one room connection. The main thread chooses it in the `open` request. */
export type RoomWorkerRequest =
	| { op: 'open'; id: number; room: string }
	| { op: 'receive'; id: number; payload: Uint8Array }
	| { op: 'close'; id: number };

export interface RoomWorkerReply {
	/** Set on the first message, which the worker sends when it has loaded. */
	ready?: true;
	/** Set on the reply to a request. The worker sends one such reply per request, in request order. */
	done?: RoomWorkResult;
	/** Frames for clients, in send order. */
	sends: Array< [ id: number, frame: RoomFrame ] >;
	/** Connections that the room closed without a `close` request. */
	closed: number[];
	/** Connections that the room closed because it reset its document. */
	resetClosed?: number[];
	/** Document measurements, for the metrics of the main thread. */
	documentSizes?: DocumentSizeEvent[];
}

/** Options that the main thread gives to the worker. */
export interface RoomWorkerData {
	/** Replaces the limits from the environment. Tests use this. */
	documentSizeLimits?: Partial< DocumentSizeLimits >;
}

if ( ! parentPort ) {
	throw new Error( 'room-worker must run as a worker thread' );
}
const port = parentPort;

setPersistence( new NoopPersistenceProvider() );

const { documentSizeLimits } = ( workerData ?? {} ) as RoomWorkerData;
if ( documentSizeLimits ) {
	setDocumentSizeLimits( documentSizeLimits );
}

const connections = new Map< number, RoomConnection >();
let sends: RoomWorkerReply[ 'sends' ] = [];
let closed: number[] = [];
let resetClosed: number[] = [];
let documentSizes: DocumentSizeEvent[] = [];
let handlingRequest = false;
let flushScheduled = false;

// A fan-out sends the same frame object to each connection of a room. One
// `postMessage` call copies an object that appears many times only once, so
// each reply carries all output of its request.
function flush( done?: RoomWorkResult ): void {
	if (
		! done &&
		sends.length === 0 &&
		closed.length === 0 &&
		resetClosed.length === 0 &&
		documentSizes.length === 0
	) {
		return;
	}
	const reply: RoomWorkerReply = { done, sends, closed };
	if ( resetClosed.length > 0 ) {
		reply.resetClosed = resetClosed;
	}
	if ( documentSizes.length > 0 ) {
		reply.documentSizes = documentSizes;
	}
	sends = [];
	closed = [];
	resetClosed = [];
	documentSizes = [];
	port.postMessage( reply );
}

/** Flush output that no request caused, such as the removal of a timed-out awareness state. */
function scheduleFlush(): void {
	if ( handlingRequest || flushScheduled ) {
		return;
	}
	flushScheduled = true;
	queueMicrotask( () => {
		flushScheduled = false;
		flush();
	} );
}

// Only the main thread records metrics, so send each measurement to it.
setDocumentSizeListener( event => {
	documentSizes.push( event );
	scheduleFlush();
} );

function open( id: number, room: string, onDone: ( result: RoomWorkResult ) => void ): void {
	const connection = localRoomBackend.createConnection( room, {
		send: ( frame, callback ) => {
			sends.push( [ id, frame ] );
			scheduleFlush();
			// The main thread closes the connection when a send to the client fails.
			callback?.();
		},
		onClose: reason => {
			if ( connections.delete( id ) ) {
				if ( reason === 'document_reset' ) {
					resetClosed.push( id );
				} else {
					closed.push( id );
				}
				scheduleFlush();
			}
		},
		// The main thread limits the requests it sends to this worker.
		pause: () => undefined,
		resume: () => undefined,
	} );
	connections.set( id, connection );
	connection.open( onDone );
}

port.on( 'message', ( request: RoomWorkerRequest ) => {
	let done: RoomWorkResult = { durationSeconds: 0, roomConnections: 0 };
	const onDone = ( result: RoomWorkResult ): void => {
		done = result;
	};

	handlingRequest = true;
	try {
		switch ( request.op ) {
			case 'open':
				open( request.id, request.room, onDone );
				break;
			case 'receive':
				connections.get( request.id )?.receive( request.payload, onDone );
				break;
			case 'close': {
				const connection = connections.get( request.id );
				// Delete first, so that `onClose` does not report a close that the main thread asked for.
				connections.delete( request.id );
				connection?.close( onDone );
				break;
			}
		}
	} finally {
		handlingRequest = false;
	}
	flush( done );
} );

const ready: RoomWorkerReply = { ready: true, sends: [], closed: [] };
port.postMessage( ready );
