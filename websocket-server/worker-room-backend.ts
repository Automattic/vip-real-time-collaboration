/**
 * Holds rooms in worker threads, so that Yjs work does not block the thread
 * that owns the sockets.
 *
 * The main thread keeps each physical socket: it parses frames, verifies
 * grants, and encodes the frames that it sends. Each room belongs to one
 * worker, chosen by a hash of the room name. That worker holds the Y.Doc and
 * runs the y-websocket protocol for all connections to the room.
 *
 * A worker that fails or stalls is replaced by a new worker in the same
 * position. Its rooms are lost, so each of its room connections closes, and
 * the clients subscribe again. The rooms of the other workers are not affected.
 */

import { extname, join } from 'node:path';
import { Worker, type Transferable } from 'node:worker_threads';
import { Gauge } from 'prom-client';

import { MAX_ROOM_WORKER_RESTARTS, ROOM_WORKER_STALL_TIMEOUT } from './config';
import { logServerError } from './error-logging';

import type {
	RoomBackend,
	RoomConnection,
	RoomConnectionHandlers,
	RoomWorkCallback,
} from './room-backend';
import type { RoomSender } from './room-websocket';
import type { RoomWorkerReply, RoomWorkerRequest } from './room-worker';

export interface WorkerRoomBackendOptions {
	/** Milliseconds without a reply, with requests pending, after which a worker is replaced. */
	stallTimeout?: number;
	/** The worker entry point. Tests use this to load a worker that can fail. */
	workerPath?: string;
}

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

/** The main-thread side of one worker position. It outlives the worker threads that fill it. */
class RoomWorker {
	public readonly label: string;
	private worker: Worker;
	private readonly connections = new Map< number, { send: RoomSender; finish: () => void } >();
	// Callbacks by request number. The worker replies in request order, so a
	// count of the replies identifies the request of each reply.
	private readonly callbacks = new Map< number, RoomWorkCallback >();
	private requestCount = 0;
	private replyCount = 0;
	// Never reset, so that a connection of a replaced worker cannot share an ID with a new one.
	private nextConnectionId = 0;
	private failures = 0;
	private closing = false;
	// The time of the last reply, or of the first request after the worker had none pending.
	private lastProgressTime = performance.now();
	private lastUtilization: EventLoopUtilization;

	public constructor(
		index: number,
		private readonly workerPath: string,
		private readonly stallTimeout: number
	) {
		this.label = String( index );
		this.worker = this.startThread();
		this.lastUtilization = this.worker.performance.eventLoopUtilization();
	}

	public get pendingRequests(): number {
		return this.requestCount - this.replyCount;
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

	/** Replace the worker when it has pending requests and has sent no reply for the stall timeout. */
	public replaceIfStalled(): void {
		if (
			this.pendingRequests === 0 ||
			performance.now() - this.lastProgressTime <= this.stallTimeout
		) {
			return;
		}
		const stalledThread = this.worker;
		this.replace(
			'room_worker_stalled',
			new Error( `Room worker sent no reply for ${ this.stallTimeout } ms` )
		);
		// `terminate()` also stops a thread that does not return to its event loop.
		void stalledThread.terminate();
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

	private startThread(): Worker {
		const thread = new Worker( this.workerPath );
		let failure: unknown;
		// A replaced thread can still emit events. Only the current thread counts.
		thread.on( 'message', ( reply: RoomWorkerReply ) => {
			if ( this.worker === thread ) {
				this.handleReply( reply );
			}
		} );
		// An uncaught error in the worker emits 'error' and then 'exit'.
		thread.on( 'error', error => {
			failure = error;
		} );
		thread.on( 'exit', code => {
			if ( this.worker === thread && ! this.closing ) {
				this.replace(
					'room_worker_failed',
					failure ?? new Error( `Room worker exited with code ${ code }` )
				);
			}
		} );
		return thread;
	}

	/**
	 * Start a new worker thread in this position and close the room connections
	 * of the old one. The caller stops the old thread if it still runs.
	 */
	private replace( event: 'room_worker_failed' | 'room_worker_stalled', error: unknown ): void {
		const lostConnections = Array.from( this.connections.values() );
		this.failures += 1;
		logServerError( 'error', event, error, {
			worker: this.label,
			failures: this.failures,
			lost_room_connections: lostConnections.length,
		} );
		// A request that always fails the worker would restart it without end.
		// Stop the process, as an uncaught exception in the main thread does.
		if ( this.failures > MAX_ROOM_WORKER_RESTARTS ) {
			throw new Error(
				`Room worker ${ this.label } was restarted ${ MAX_ROOM_WORKER_RESTARTS } times and failed again`
			);
		}

		this.worker = this.startThread();
		this.lastUtilization = this.worker.performance.eventLoopUtilization();
		this.connections.clear();
		this.callbacks.clear();
		this.requestCount = 0;
		this.replyCount = 0;
		// Each session reports the close to its client, and the client subscribes again.
		for ( const connection of lostConnections ) {
			connection.finish();
		}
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

	private handleReply( reply: RoomWorkerReply ): void {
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
	}
}

export function createWorkerRoomBackend(
	workerCount: number,
	{
		stallTimeout = ROOM_WORKER_STALL_TIMEOUT,
		// The extension is `.ts` under tsx and `.js` in the compiled output.
		workerPath = join( __dirname, `room-worker${ extname( __filename ) }` ),
	}: WorkerRoomBackendOptions = {}
): WorkerRoomBackend {
	const workers = Array.from(
		{ length: workerCount },
		( _unused, index ) => new RoomWorker( index, workerPath, stallTimeout )
	);
	for ( const worker of workers ) {
		roomWorkers.add( worker );
	}
	const stallCheck = setInterval(
		() => {
			for ( const worker of workers ) {
				worker.replaceIfStalled();
			}
		},
		Math.min( 1000, stallTimeout )
	);
	stallCheck.unref();

	return {
		createConnection( room, handlers ) {
			const worker = workers[ hashRoom( room ) % workers.length ];
			if ( ! worker ) {
				throw new Error( 'The worker room backend has no workers' );
			}
			return worker.createConnection( room, handlers );
		},
		async close() {
			clearInterval( stallCheck );
			for ( const worker of workers ) {
				roomWorkers.delete( worker );
			}
			await Promise.all( workers.map( worker => worker.terminate() ) );
		},
	};
}
