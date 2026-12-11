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
 *
 * The main thread reads sockets faster than a busy worker handles requests.
 * When the payload bytes that wait for one worker pass a limit, the main
 * thread stops reading from the sockets that send to that worker.
 */

import { extname, join } from 'node:path';
import { Worker, type Transferable } from 'node:worker_threads';
import { Gauge, Histogram } from 'prom-client';

import {
	MAX_ROOM_WORKER_RESTARTS,
	ROOM_WORKER_MAX_HEAP_MB,
	ROOM_WORKER_MAX_PENDING_BYTES,
	ROOM_WORKER_RESTART_WINDOW,
	ROOM_WORKER_STALL_TIMEOUT,
} from './config';
import { logServerError } from './error-logging';
import { recordDocumentSize } from './metrics';

import type { DocumentSizeLimits } from './document-reset';
import type {
	RoomBackend,
	RoomCloseReason,
	RoomConnection,
	RoomConnectionHandlers,
	RoomWorkCallback,
} from './room-backend';
import type { RoomWorkerData, RoomWorkerReply, RoomWorkerRequest } from './room-worker';

export interface WorkerRoomBackendOptions {
	/** Milliseconds without a reply, with requests pending, after which a worker is replaced. */
	stallTimeout?: number;
	/** Heap limit of each worker in MB. With 0, a worker has the same limit as the main thread. */
	maxHeapMb?: number;
	/** Payload bytes that can wait for one worker before the sockets that send to it are paused. */
	maxPendingBytes?: number;
	/** Milliseconds in which one worker can be replaced `MAX_ROOM_WORKER_RESTARTS` times. */
	restartWindow?: number;
	/** The worker entry point. Tests use this to load a worker that can fail. */
	workerPath?: string;
	/** Replaces the document size limits from the environment. Tests use this. */
	documentSizeLimits?: Partial< DocumentSizeLimits >;
}

export interface WorkerRoomBackend extends RoomBackend {
	isReady(): boolean;
	drain( timeout: number ): Promise< void >;
	/** Stop the workers. All rooms are lost. */
	close(): Promise< void >;
}

type EventLoopUtilization = ReturnType< Worker[ 'performance' ][ 'eventLoopUtilization' ] >;

interface PendingRequest {
	postedAt: number;
	bytes: number;
	onDone?: RoomWorkCallback;
}

interface WorkerConnection {
	handlers: RoomConnectionHandlers;
	/** Report the close to the session one time. */
	finish: ( reason?: RoomCloseReason ) => void;
	paused: boolean;
}

// Pausing a socket does not stop the messages that the main thread has already
// read. When the pending bytes reach this multiple of the pause limit, a
// connection that sends more is closed, and its client subscribes again.
const CLOSE_LIMIT_FACTOR = 4;
const DRAIN_POLL_INTERVAL = 10;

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
	name: 'wpvip_rtc_room_worker_pending_bytes',
	help: 'Payload bytes of the requests that a room worker has not yet handled',
	labelNames: [ 'worker' ],
	collect() {
		this.reset();
		for ( const roomWorker of roomWorkers ) {
			this.set( { worker: roomWorker.label }, roomWorker.pendingBytes );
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

// `wpvip_rtc_message_duration_seconds` counts only the time a message was
// handled. A busy worker makes its rooms slow through this waiting time.
const waitHistogram = new Histogram( {
	name: 'wpvip_rtc_room_worker_wait_seconds',
	help: 'Time a request waited for its room worker, without the time the worker handled it',
	buckets: [ 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 3, 10 ], // 100µs to 10s
} );

/** A room must map to the same worker for each client, so the hash must not vary between calls. */
function hashRoom( room: string ): number {
	let hash = 0;
	for ( let index = 0; index < room.length; index += 1 ) {
		hash = ( hash * 31 + room.charCodeAt( index ) ) % 0x100000000;
	}
	return hash;
}

function hasHeapSizeFlag(): boolean {
	return [ process.env.NODE_OPTIONS ?? '', ...process.execArgv ].some( option =>
		/--max[-_]old[-_]space[-_]size/.test( option )
	);
}

/** The main-thread side of one worker position. It outlives the worker threads that fill it. */
class RoomWorker {
	public readonly label: string;
	public ready = false;
	public pendingBytes = 0;
	private worker: Worker;
	private readonly connections = new Map< number, WorkerConnection >();
	// Requests by request number. The worker replies in request order, so a
	// count of the replies identifies the request of each reply.
	private readonly pending = new Map< number, PendingRequest >();
	private requestCount = 0;
	private replyCount = 0;
	private pausedConnections = 0;
	// Never reset, so that a connection of a replaced worker cannot share an ID with a new one.
	private nextConnectionId = 0;
	private failureTimes: number[] = [];
	private closing = false;
	// The time of the last reply, or of the first request after the worker had none pending.
	private lastProgressTime = performance.now();
	private lastUtilization: EventLoopUtilization;

	public constructor(
		index: number,
		private readonly options: Required< WorkerRoomBackendOptions >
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
			performance.now() - this.lastProgressTime <= this.options.stallTimeout
		) {
			return;
		}
		const stalledThread = this.worker;
		this.replace(
			'room_worker_stalled',
			new Error( `Room worker sent no reply for ${ this.options.stallTimeout } ms` )
		);
		// `terminate()` also stops a thread that does not return to its event loop.
		void stalledThread.terminate();
	}

	public createConnection( room: string, handlers: RoomConnectionHandlers ): RoomConnection {
		const id = this.nextConnectionId;
		this.nextConnectionId += 1;

		let finished = false;
		const finish = ( reason?: RoomCloseReason ): void => {
			if ( ! finished ) {
				finished = true;
				handlers.onClose( reason );
			}
		};

		return {
			open: onDone => {
				if ( finished ) {
					return;
				}
				this.connections.set( id, { handlers, finish, paused: false } );
				this.post( { op: 'open', id, room }, 0, onDone );
			},
			receive: ( payload, onDone ) => {
				const connection = this.connections.get( id );
				if ( ! connection ) {
					return;
				}
				if ( this.pendingBytes > this.options.maxPendingBytes * CLOSE_LIMIT_FACTOR ) {
					// The session reports the close with the code that makes the client subscribe again.
					this.post( { op: 'close', id } );
					this.remove( id )?.finish();
					return;
				}
				// The payload views a buffer that `ws` owns, and a clone would copy
				// that whole buffer. Copy only the payload, and transfer the copy.
				const copy = payload.slice();
				this.post( { op: 'receive', id, payload: copy }, copy.byteLength, onDone, [ copy.buffer ] );
				if ( this.pendingBytes > this.options.maxPendingBytes && ! connection.paused ) {
					connection.paused = true;
					this.pausedConnections += 1;
					handlers.pause();
				}
			},
			close: onDone => {
				// The worker can still hold output for this connection. Removing the
				// connection here drops that output when it arrives.
				if ( this.remove( id ) ) {
					this.post( { op: 'close', id }, 0, onDone );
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
		const { documentSizeLimits, maxHeapMb, workerPath } = this.options;
		const workerData: RoomWorkerData = { documentSizeLimits };
		const thread = new Worker( workerPath, {
			workerData,
			...( maxHeapMb > 0 ? { resourceLimits: { maxOldGenerationSizeMb: maxHeapMb } } : {} ),
		} );
		let failure: unknown;
		// A replaced thread can still emit events. Only the current thread counts.
		thread.on( 'message', ( reply: RoomWorkerReply ) => {
			if ( this.worker === thread ) {
				this.handleReply( reply );
			}
		} );
		// An uncaught error in the worker emits 'error' and then 'exit'. A worker
		// that reaches its heap limit fails with ERR_WORKER_OUT_OF_MEMORY.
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
		const lostConnections = Array.from( this.connections.keys() );
		const now = performance.now();
		// Rare failures over a long time must not add up, so count only recent ones.
		this.failureTimes = this.failureTimes.filter( time => now - time < this.options.restartWindow );
		this.failureTimes.push( now );
		logServerError( 'error', event, error, {
			worker: this.label,
			failures: this.failureTimes.length,
			lost_room_connections: lostConnections.length,
		} );
		// A request that always fails the worker would restart it without end.
		// Stop the process, as an uncaught exception in the main thread does.
		if ( this.failureTimes.length > MAX_ROOM_WORKER_RESTARTS ) {
			throw new Error(
				`Room worker ${ this.label } was restarted ${ MAX_ROOM_WORKER_RESTARTS } times in ${ this.options.restartWindow } ms and failed again`
			);
		}

		this.worker = this.startThread();
		this.ready = false;
		this.lastUtilization = this.worker.performance.eventLoopUtilization();
		this.pending.clear();
		this.pendingBytes = 0;
		this.requestCount = 0;
		this.replyCount = 0;
		// Each session reports the close to its client, and the client subscribes again.
		for ( const id of lostConnections ) {
			this.remove( id )?.finish();
		}
	}

	/** Forget a connection, and let its socket read again if this worker paused it. */
	private remove( id: number ): WorkerConnection | undefined {
		const connection = this.connections.get( id );
		if ( connection ) {
			this.connections.delete( id );
			this.resume( connection );
		}
		return connection;
	}

	private resume( connection: WorkerConnection ): void {
		if ( connection.paused ) {
			connection.paused = false;
			this.pausedConnections -= 1;
			connection.handlers.resume();
		}
	}

	private post(
		request: RoomWorkerRequest,
		bytes = 0,
		onDone?: RoomWorkCallback,
		transfer?: Transferable[]
	): void {
		const now = performance.now();
		if ( this.pendingRequests === 0 ) {
			this.lastProgressTime = now;
		}
		this.requestCount += 1;
		this.pendingBytes += bytes;
		this.pending.set( this.requestCount, { postedAt: now, bytes, onDone } );
		this.worker.postMessage( request, transfer );
	}

	private handleReply( reply: RoomWorkerReply ): void {
		if ( reply.ready ) {
			this.ready = true;
		}
		for ( const [ id, frame ] of reply.sends ) {
			this.connections.get( id )?.handlers.send( frame );
		}
		for ( const id of reply.closed ) {
			this.remove( id )?.finish();
		}
		for ( const id of reply.resetClosed ?? [] ) {
			this.remove( id )?.finish( 'document_reset' );
		}
		for ( const event of reply.documentSizes ?? [] ) {
			recordDocumentSize( event );
		}
		if ( ! reply.done ) {
			return;
		}

		const now = performance.now();
		this.replyCount += 1;
		this.lastProgressTime = now;
		const request = this.pending.get( this.replyCount );
		if ( ! request ) {
			return;
		}
		this.pending.delete( this.replyCount );
		this.pendingBytes -= request.bytes;
		waitHistogram.observe(
			Math.max( 0, ( now - request.postedAt ) / 1000 - reply.done.durationSeconds )
		);
		// Resume at half the limit, so that a socket does not switch state on each reply.
		if ( this.pausedConnections > 0 && this.pendingBytes <= this.options.maxPendingBytes / 2 ) {
			for ( const connection of this.connections.values() ) {
				this.resume( connection );
			}
		}
		request.onDone?.( reply.done );
	}
}

export function createWorkerRoomBackend(
	workerCount: number,
	{
		stallTimeout = ROOM_WORKER_STALL_TIMEOUT,
		maxHeapMb = ROOM_WORKER_MAX_HEAP_MB,
		maxPendingBytes = ROOM_WORKER_MAX_PENDING_BYTES,
		restartWindow = ROOM_WORKER_RESTART_WINDOW,
		// The extension is `.ts` under tsx and `.js` in the compiled output.
		workerPath = join( __dirname, `room-worker${ extname( __filename ) }` ),
		documentSizeLimits = {},
	}: WorkerRoomBackendOptions = {}
): WorkerRoomBackend {
	// REQUIRED OPERATOR WORK: wpvip-operator must not set --max-old-space-size in
	// NODE_OPTIONS for a server that runs room workers. V8 applies that flag to
	// each worker in place of the worker's own limit, so each of the heaps could
	// grow to the size of the flag, and together they exceed the container
	// limit. The operator must remove the flag in the same rollout that deploys
	// this image with room workers. Without workers, the main thread holds all
	// documents and still needs the flag.
	if ( maxHeapMb > 0 && hasHeapSizeFlag() ) {
		// eslint-disable-next-line no-console
		console.warn(
			'--max-old-space-size is set, so the heap limit of the room workers is not applied. Remove the flag from NODE_OPTIONS.'
		);
	}
	const options = {
		stallTimeout,
		maxHeapMb,
		maxPendingBytes,
		restartWindow,
		workerPath,
		documentSizeLimits,
	};
	const workers = Array.from(
		{ length: workerCount },
		( _unused, index ) => new RoomWorker( index, options )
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
	let started = false;

	return {
		createConnection( room, handlers ) {
			const worker = workers[ hashRoom( room ) % workers.length ];
			if ( ! worker ) {
				throw new Error( 'The worker room backend has no workers' );
			}
			return worker.createConnection( room, handlers );
		},
		// True from the time that each worker has loaded. A later replacement does
		// not make the backend unready, because the other workers still serve.
		isReady() {
			started ||= workers.every( worker => worker.ready );
			return started;
		},
		async drain( timeout ) {
			const deadline = performance.now() + timeout;
			while (
				workers.some( worker => worker.pendingRequests > 0 ) &&
				performance.now() < deadline
			) {
				// eslint-disable-next-line no-await-in-loop -- poll with a bound.
				await new Promise< void >( resolve => setTimeout( resolve, DRAIN_POLL_INTERVAL ) );
			}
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
