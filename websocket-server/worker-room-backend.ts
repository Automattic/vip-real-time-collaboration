/**
 * Holds rooms in worker threads, so that Yjs work does not block the thread
 * that owns the sockets.
 *
 * The main thread keeps each physical socket: it parses frames, verifies
 * grants, and encodes the frames that it sends. Each room belongs to one
 * worker, chosen by a hash of the room name. That worker holds the Y.Doc and
 * runs the y-websocket protocol for all connections to the room.
 */

import { extname, join } from 'node:path';
import { Worker, type Transferable } from 'node:worker_threads';
import { Gauge } from 'prom-client';

import { ROOM_WORKER_STALL_TIMEOUT } from './config';

import type {
	RoomBackend,
	RoomConnection,
	RoomConnectionHandlers,
	RoomWorkCallback,
} from './room-backend';
import type { RoomSender } from './room-websocket';
import type { RoomWorkerReply, RoomWorkerRequest } from './room-worker';

export interface WorkerRoomBackend extends RoomBackend {
	/** Stop the workers. All rooms are lost. */
	close(): Promise< void >;
}

type EventLoopUtilization = ReturnType< Worker[ 'performance' ][ 'eventLoopUtilization' ] >;

const roomWorkers = new Set< RoomWorker >();

new Gauge( {
	name: 'wpvip_rtc_room_worker_pending_requests',
	help: 'Number of requests that a room worker has not yet handled',
	labelNames: [ 'worker' ],
	collect() {
		this.reset();
		for ( const roomWorker of roomWorkers ) {
			this.set( { worker: roomWorker.label }, roomWorker.pendingRequests );
		}
	},
} );

new Gauge( {
	name: 'wpvip_rtc_room_worker_event_loop_utilization',
	help: 'Fraction of the time since the previous scrape that a room worker was busy',
	labelNames: [ 'worker' ],
	collect() {
		this.reset();
		for ( const roomWorker of roomWorkers ) {
			this.set( { worker: roomWorker.label }, roomWorker.eventLoopUtilization() );
		}
	},
} );

/** A room must map to the same worker for each client, so the hash must not vary between calls. */
function hashRoom( room: string ): number {
	let hash = 0;
	for ( let index = 0; index < room.length; index += 1 ) {
		hash = ( hash * 31 + room.charCodeAt( index ) ) % 0x100000000;
	}
	return hash;
}

/** The main-thread side of one worker thread. */
class RoomWorker {
	public readonly label: string;
	private readonly worker: Worker;
	private readonly connections = new Map< number, { send: RoomSender; finish: () => void } >();
	// Callbacks by request number. The worker replies in request order, so a
	// count of the replies identifies the request of each reply.
	private readonly callbacks = new Map< number, RoomWorkCallback >();
	private requestCount = 0;
	private replyCount = 0;
	private nextConnectionId = 0;
	private closing = false;
	// The time of the last reply, or of the first request after the worker had none pending.
	private lastProgressTime = performance.now();
	private lastUtilization: EventLoopUtilization;

	public constructor( index: number ) {
		this.label = String( index );
		// The extension is `.ts` under tsx and `.js` in the compiled output.
		this.worker = new Worker( join( __dirname, `room-worker${ extname( __filename ) }` ) );
		this.lastUtilization = this.worker.performance.eventLoopUtilization();
		this.worker.on( 'message', this.handleReply );
		// The rooms of a failed worker are lost and its connections cannot recover.
		// Fail the process, as an uncaught exception in the main thread does.
		this.worker.on( 'error', error => {
			throw error;
		} );
		this.worker.on( 'exit', code => {
			if ( ! this.closing ) {
				throw new Error( `Room worker ${ this.label } exited with code ${ code }` );
			}
		} );
	}

	public get pendingRequests(): number {
		return this.requestCount - this.replyCount;
	}

	/** True when the worker has pending requests and has sent no reply for the stall timeout. */
	public get stalled(): boolean {
		return (
			this.pendingRequests > 0 &&
			performance.now() - this.lastProgressTime > ROOM_WORKER_STALL_TIMEOUT
		);
	}

	public eventLoopUtilization(): number {
		const current = this.worker.performance.eventLoopUtilization();
		const { utilization } = this.worker.performance.eventLoopUtilization(
			current,
			this.lastUtilization
		);
		this.lastUtilization = current;
		return utilization;
	}

	public createConnection( room: string, handlers: RoomConnectionHandlers ): RoomConnection {
		const id = this.nextConnectionId;
		this.nextConnectionId += 1;

		let finished = false;
		const finish = (): void => {
			if ( ! finished ) {
				finished = true;
				handlers.onClose();
			}
		};

		return {
			open: onDone => {
				if ( finished ) {
					return;
				}
				this.connections.set( id, { send: handlers.send, finish } );
				this.post( { op: 'open', id, room }, onDone );
			},
			receive: ( payload, onDone ) => {
				if ( ! this.connections.has( id ) ) {
					return;
				}
				// The payload views a buffer that `ws` owns, and a clone would copy
				// that whole buffer. Copy only the payload, and transfer the copy.
				const copy = payload.slice();
				this.post( { op: 'receive', id, payload: copy }, onDone, [ copy.buffer ] );
			},
			close: onDone => {
				// The worker can still hold output for this connection. Deleting the
				// connection here drops that output when it arrives.
				if ( this.connections.delete( id ) ) {
					this.post( { op: 'close', id }, onDone );
				}
				finish();
			},
		};
	}

	public async terminate(): Promise< void > {
		this.closing = true;
		await this.worker.terminate();
	}

	private post(
		request: RoomWorkerRequest,
		onDone?: RoomWorkCallback,
		transfer?: Transferable[]
	): void {
		if ( this.pendingRequests === 0 ) {
			this.lastProgressTime = performance.now();
		}
		this.requestCount += 1;
		if ( onDone ) {
			this.callbacks.set( this.requestCount, onDone );
		}
		this.worker.postMessage( request, transfer );
	}

	private readonly handleReply = ( reply: RoomWorkerReply ): void => {
		for ( const [ id, payload ] of reply.sends ) {
			this.connections.get( id )?.send( payload );
		}
		for ( const id of reply.closed ) {
			const connection = this.connections.get( id );
			if ( connection ) {
				this.connections.delete( id );
				connection.finish();
			}
		}
		if ( reply.done ) {
			this.replyCount += 1;
			this.lastProgressTime = performance.now();
			const callback = this.callbacks.get( this.replyCount );
			if ( callback ) {
				this.callbacks.delete( this.replyCount );
				callback( reply.done );
			}
		}
	};
}

export function createWorkerRoomBackend( workerCount: number ): WorkerRoomBackend {
	const workers = Array.from(
		{ length: workerCount },
		( _unused, index ) => new RoomWorker( index )
	);
	for ( const worker of workers ) {
		roomWorkers.add( worker );
	}

	return {
		createConnection( room, handlers ) {
			const worker = workers[ hashRoom( room ) % workers.length ];
			if ( ! worker ) {
				throw new Error( 'The worker room backend has no workers' );
			}
			return worker.createConnection( room, handlers );
		},
		isHealthy() {
			return workers.every( worker => ! worker.stalled );
		},
		async close() {
			for ( const worker of workers ) {
				roomWorkers.delete( worker );
			}
			await Promise.all( workers.map( worker => worker.terminate() ) );
		},
	};
}
