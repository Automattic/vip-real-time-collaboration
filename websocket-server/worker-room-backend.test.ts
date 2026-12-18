import './test-env';

import { docs } from '@y/websocket-server/utils';
import jwt from 'jsonwebtoken';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { register } from 'prom-client';
import { WebSocket } from 'ws';
import * as Y from 'yjs';

import { JWT_SECRET } from './config';
import { decodeMessage, encodeMessage, MULTIPLEX_SUBPROTOCOL } from './protocol';
import { closeRtcServer, createRtcServer, type RtcServer } from './server';
import { createWorkerRoomBackend, type WorkerRoomBackend } from './worker-room-backend';

import type { AddressInfo } from 'node:net';

const MESSAGE_SYNC = 0;
const SYNC_STEP_1 = 0;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;
const WORKER_COUNT = 2;
// More rooms than workers, so that each worker holds at least one room.
const ROOMS = Array.from( { length: 8 }, ( _unused, index ) => `site-7/postType/post-${ index }` );

function roomAt( index: number ): string {
	const room = ROOMS[ index ];
	assert.ok( room );
	return room;
}

function grant( room: string, clientId: string, userId: number ): string {
	return jwt.sign(
		{
			blog_id: 7,
			room_name: room,
			user_id: userId,
			username: `user-${ userId }`,
			wp_client_id: clientId,
		},
		JWT_SECRET
	);
}

async function waitFor(
	condition: () => boolean | Promise< boolean >,
	timeout = 2000
): Promise< void > {
	for ( let attempt = 0; attempt < timeout / 5; attempt += 1 ) {
		// eslint-disable-next-line no-await-in-loop -- poll with a bound.
		if ( await condition() ) {
			return;
		}
		// eslint-disable-next-line no-await-in-loop -- each delay precedes the next bounded poll.
		await new Promise< void >( resolve => setTimeout( resolve, 5 ) );
	}
	assert.fail( 'Condition was not met in time' );
}

/** One physical connection that syncs a Y.Doc for each room it subscribes to. */
class TestClient {
	public readonly documents = new Map< string, Y.Doc >();
	public readonly closedRooms = new Map< string, number >();
	public physicalCloseCode: number | undefined;
	private socket!: WebSocket;

	public constructor(
		private readonly clientId: string,
		private readonly userId: number
	) {}

	public async connect( baseUrl: string ): Promise< void > {
		const auth = grant( roomAt( 0 ), this.clientId, this.userId );
		this.socket = new WebSocket( `${ baseUrl }/_ws/vip-rtc?auth=${ auth }`, MULTIPLEX_SUBPROTOCOL );
		this.socket.on( 'message', data => this.handleMessage( data as Uint8Array ) );
		this.socket.on( 'close', code => {
			this.physicalCloseCode = code;
		} );
		await once( this.socket, 'open' );
	}

	public subscribe( room: string ): Y.Doc {
		const document = new Y.Doc();
		this.documents.set( room, document );
		document.on( 'update', ( update: Uint8Array, origin: unknown ) => {
			if ( origin !== this ) {
				this.sendSync( room, SYNC_UPDATE, update );
			}
		} );
		this.socket.send(
			encodeMessage( {
				type: 'subscribe',
				room,
				grant: grant( room, this.clientId, this.userId ),
			} )
		);
		return document;
	}

	public unsubscribe( room: string ): void {
		this.socket.send( encodeMessage( { type: 'unsubscribe', room } ) );
	}

	public async close(): Promise< void > {
		if ( this.socket.readyState !== WebSocket.CLOSED ) {
			this.socket.close();
			await once( this.socket, 'close' );
		}
	}

	private sendSync( room: string, syncType: number, body: Uint8Array ): void {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint( encoder, MESSAGE_SYNC );
		encoding.writeVarUint( encoder, syncType );
		encoding.writeVarUint8Array( encoder, body );
		this.socket.send(
			encodeMessage( { type: 'data', room, payload: encoding.toUint8Array( encoder ) } )
		);
	}

	private handleMessage( data: Uint8Array ): void {
		const message = decodeMessage( data );
		const document = this.documents.get( message.room );
		if ( ! document ) {
			return;
		}
		if ( message.type === 'room_closed' ) {
			this.closedRooms.set( message.room, message.code );
			return;
		}
		if ( message.type === 'subscribed' ) {
			this.sendSync( message.room, SYNC_STEP_1, Y.encodeStateVector( document ) );
			return;
		}
		if ( message.type !== 'data' ) {
			return;
		}
		const decoder = decoding.createDecoder( message.payload );
		if ( decoding.readVarUint( decoder ) !== MESSAGE_SYNC ) {
			return;
		}
		const syncType = decoding.readVarUint( decoder );
		const body = decoding.readVarUint8Array( decoder );
		if ( syncType === SYNC_STEP_1 ) {
			this.sendSync( message.room, SYNC_STEP_2, Y.encodeStateAsUpdate( document, body ) );
		} else {
			Y.applyUpdate( document, body, this );
			if ( syncType === SYNC_STEP_2 ) {
				document.emit( 'sync', [ true, document ] );
			}
		}
	}
}

async function metricValues( name: string ): Promise< Array< { value: number; labels: object } > > {
	const metric = register.getSingleMetric( name );
	assert.ok( metric );
	return ( await metric.get() ).values;
}

async function restartCount( reason: string ): Promise< number > {
	const values = await metricValues( 'wpvip_rtc_room_worker_restarts_total' );
	return values
		.filter( value => {
			const labels = value.labels as Record< string, string >;
			return labels.worker === '0' && labels.reason === reason;
		} )
		.reduce( ( sum, value ) => sum + value.value, 0 );
}

async function updateDurationCount(): Promise< number > {
	const values = await metricValues( 'wpvip_rtc_message_duration_seconds' );
	return values
		.filter( value => {
			const labels = value.labels as Record< string, string >;
			return (
				labels.type === 'update' && labels.room_kind === 'postType/post' && labels.le === '+Inf'
			);
		} )
		.reduce( ( total, value ) => total + value.value, 0 );
}

describe( 'worker room backend', () => {
	let backend: WorkerRoomBackend;
	let rtcServer: RtcServer;
	let baseUrl: string;
	const testClients: TestClient[] = [];

	async function connectClient( clientId: string, userId: number ): Promise< TestClient > {
		const client = new TestClient( clientId, userId );
		testClients.push( client );
		await client.connect( baseUrl );
		return client;
	}

	before( async () => {
		backend = createWorkerRoomBackend( WORKER_COUNT );
		rtcServer = createRtcServer( { connectionTimeout: 60_000, roomBackend: backend } );
		rtcServer.server.listen( 0, '127.0.0.1' );
		await once( rtcServer.server, 'listening' );
		baseUrl = `ws://127.0.0.1:${ ( rtcServer.server.address() as AddressInfo ).port }`;
	} );

	afterEach( async () => {
		await Promise.all( testClients.splice( 0 ).map( client => client.close() ) );
	} );

	after( async () => {
		rtcServer.wss.close();
		await new Promise< void >( resolve => rtcServer.server.close( () => resolve() ) );
		await backend.close();
	} );

	it( 'syncs two clients in each room without a Y.Doc in the main thread', async () => {
		const updatesBefore = await updateDurationCount();
		const writer = await connectClient( 'client-writer', 1 );
		const reader = await connectClient( 'client-reader', 2 );

		for ( const room of ROOMS ) {
			writer.subscribe( room ).getText( 'content' ).insert( 0, `text of ${ room }` );
			reader.subscribe( room );
		}

		await waitFor( () =>
			ROOMS.every(
				room => reader.documents.get( room )?.getText( 'content' ).toJSON() === `text of ${ room }`
			)
		);

		// A later update reaches the other client through the fan-out of the room.
		const room = roomAt( 3 );
		reader.documents.get( room )?.getText( 'content' ).insert( 0, 'more ' );
		await waitFor(
			() => writer.documents.get( room )?.getText( 'content' ).toJSON() === `more text of ${ room }`
		);

		assert.strictEqual( docs.size, 0 );
		// The workers report the duration of each update that they handle.
		await waitFor(
			async () => ( await updateDurationCount() ) >= updatesBefore + ROOMS.length + 1
		);

		const pending = await metricValues( 'wpvip_rtc_room_worker_pending_requests' );
		assert.deepStrictEqual(
			pending.map( value => value.labels ),
			[ { worker: '0' }, { worker: '1' } ]
		);
	} );

	it( 'sends collection saves only to the other client', async () => {
		const room = 'site-7/postType/post-collection';
		const writer = await connectClient( 'client-writer', 1 );
		const reader = await connectClient( 'client-reader', 2 );
		const writerDoc = writer.subscribe( room );
		const readerDoc = reader.subscribe( room );
		await waitFor( () => writerDoc.isSynced && readerDoc.isSynced );
		const writerState = writerDoc.getMap( 'state' );
		const readerState = readerDoc.getMap( 'state' );
		// A client with history that the server must never store.
		writerState.set( 'version', 1 );
		const remoteSaves: unknown[] = [];
		writerState.observe( ( event, transaction ) => {
			if ( ! transaction.local && event.keysChanged.has( 'savedAt' ) ) {
				remoteSaves.push( writerState.get( 'savedAt' ) );
			}
		} );

		writerState.set( 'savedAt', 1_800_000_000_001 );
		await waitFor( () => readerState.get( 'savedAt' ) === 1_800_000_000_001 );
		readerState.set( 'savedAt', 1_800_000_000_002 );
		await waitFor( () => writerState.get( 'savedAt' ) === 1_800_000_000_002 );

		assert.deepStrictEqual( remoteSaves, [ 1_800_000_000_002 ] );
		assert.strictEqual( readerState.get( 'version' ), undefined );
		assert.strictEqual( docs.size, 0 );
	} );

	it( 'does not deliver room updates to a client that unsubscribed', async () => {
		const room = roomAt( 0 );
		const writer = await connectClient( 'client-writer', 1 );
		const reader = await connectClient( 'client-reader', 2 );
		const writerText = writer.subscribe( room ).getText( 'content' );
		const readerText = reader.subscribe( room ).getText( 'content' );

		writerText.insert( 0, 'first' );
		await waitFor( () => readerText.toJSON().includes( 'first' ) );
		const textAtUnsubscribe = readerText.toJSON();

		reader.unsubscribe( room );
		writerText.insert( 0, 'second ' );

		// A third client proves that the worker handled the update that followed the unsubscribe.
		const witness = await connectClient( 'client-witness', 3 );
		const witnessText = witness.subscribe( room ).getText( 'content' );
		await waitFor( () => witnessText.toJSON().includes( 'second' ) );

		assert.strictEqual( readerText.toJSON(), textAtUnsubscribe );
		assert.strictEqual( reader.closedRooms.size, 0 );
	} );
} );

// `test-room-worker.ts` fails on a room named `crash` and never returns on a room named `stall`.
const FAULTY_WORKER_PATH = join( __dirname, 'test-room-worker.ts' );

interface WorkerLogRecord {
	rtc_level: string;
	rtc_event: string;
	rtc_worker: string;
	rtc_failures: number;
	rtc_lost_room_connections: number;
	rtc_error: { message: string };
}

function parseLogRecords( lines: string[] ): WorkerLogRecord[] {
	return lines
		.filter( line => line.startsWith( '{"' ) )
		.map( line => JSON.parse( line ) as WorkerLogRecord );
}

/** Run a script with a worker room backend in its own process, because a worker failure can stop the process. */
function runChild( script: string, nodeOptions = '' ): SpawnSyncReturns< string > {
	// Reuse the test runner's loader, including when npm runs tsx from its cache.
	const loaderArgs = process.execArgv.flatMap( ( arg, index ) =>
		arg === '--require' || arg === '--import' ? process.execArgv.slice( index, index + 2 ) : []
	);
	const child = spawnSync(
		process.execPath,
		[
			...loaderArgs,
			'--eval',
			`
			process.env.VIP_RTC_WS_AUTH_SECRET = 'test-secret';
			const { createWorkerRoomBackend } = require('./worker-room-backend.ts');
			const handlers = { send() {}, onClose() {}, pause() {}, resume() {} };
			${ script }
			`,
		],
		{
			cwd: __dirname,
			encoding: 'utf8',
			timeout: 60_000,
			env: { ...process.env, NODE_OPTIONS: nodeOptions },
		}
	);
	assert.ifError( child.error );
	return child;
}

// Fills the heap of a worker that has a limit of 128 MB, and prints the peak memory of the process.
// The memory is free again when the worker has failed, so the script samples it while the worker runs.
const OUT_OF_MEMORY_SCRIPT = `
	const backend = createWorkerRoomBackend( 1, { maxHeapMb: 128, workerPath: './test-room-worker.ts' } );
	let peak = 0;
	setInterval( () => { peak = Math.max( peak, process.memoryUsage().rss ); }, 10 );
	backend.createConnection( 'oom', { ...handlers, onClose: () => {
		console.log( 'peak_rss_mb=' + Math.round( peak / 1048576 ) );
		process.exit( 0 );
	} } ).open();
`;

function peakRssMb( stdout: string ): number {
	return Number( /peak_rss_mb=(\d+)/.exec( stdout )?.[ 1 ] );
}

describe( 'worker replacement', () => {
	let backend: WorkerRoomBackend;
	let rtcServer: RtcServer;
	let logLines: string[];
	const testClients: TestClient[] = [];

	// One worker, so that the faulty room and the healthy room share it.
	async function startServer( stallTimeout?: number, maxHeapMb?: number ): Promise< string > {
		logLines = [];
		mock.method( fs, 'writeSync', ( _fd: number, line: string ) => {
			logLines.push( line );
			return Buffer.byteLength( line );
		} );
		backend = createWorkerRoomBackend( 1, {
			stallTimeout,
			maxHeapMb,
			workerPath: FAULTY_WORKER_PATH,
		} );
		rtcServer = createRtcServer( { connectionTimeout: 60_000, roomBackend: backend } );
		rtcServer.server.listen( 0, '127.0.0.1' );
		await once( rtcServer.server, 'listening' );
		return `ws://127.0.0.1:${ ( rtcServer.server.address() as AddressInfo ).port }`;
	}

	async function connectClient( baseUrl: string, clientId: string ): Promise< TestClient > {
		const client = new TestClient( clientId, 1 );
		testClients.push( client );
		await client.connect( baseUrl );
		return client;
	}

	afterEach( async () => {
		await Promise.all( testClients.splice( 0 ).map( client => client.close() ) );
		rtcServer.wss.close();
		await new Promise< void >( resolve => rtcServer.server.close( () => resolve() ) );
		await backend.close();
		mock.restoreAll();
	} );

	for ( const [ fault, event, stallTimeout, maxHeapMb, errorPattern ] of [
		[ 'crash', 'room_worker_failed', undefined, undefined, /Test worker failure/ ],
		[ 'stall', 'room_worker_stalled', 1500, undefined, /sent no reply/ ],
		// The worker reaches its own heap limit. The main thread and its sockets continue.
		[ 'oom', 'room_worker_failed', undefined, 128, /memory limit/ ],
	] as const ) {
		it( `replaces a worker after a ${ fault } and lets its clients subscribe again`, async () => {
			const baseUrl = await startServer( stallTimeout, maxHeapMb );
			const reason = event === 'room_worker_stalled' ? 'stalled' : 'failed';
			const otherReason = reason === 'stalled' ? 'failed' : 'stalled';
			// The registry is shared by the tests of this file, so compare with the start values.
			const restartsBefore = await restartCount( reason );
			const otherRestartsBefore = await restartCount( otherReason );
			const room = roomAt( 0 );
			const writer = await connectClient( baseUrl, 'client-writer' );
			const reader = await connectClient( baseUrl, 'client-reader' );
			writer.subscribe( room ).getText( 'content' ).insert( 0, 'before' );
			const readerText = reader.subscribe( room ).getText( 'content' );
			await waitFor( () => readerText.toJSON() === 'before' );

			writer.subscribe( `site-7/postType/${ fault }-1` );

			// The room connections of the lost worker close with the code that makes a client retry.
			await waitFor( () => writer.closedRooms.size === 2 && reader.closedRooms.size === 1 );
			assert.strictEqual( writer.closedRooms.get( room ), 4005 );
			assert.strictEqual( reader.closedRooms.get( room ), 4005 );
			assert.strictEqual( writer.physicalCloseCode, undefined );
			assert.strictEqual( reader.physicalCloseCode, undefined );

			const records = parseLogRecords( logLines );
			assert.strictEqual( records.length, 1 );
			assert.strictEqual( records[ 0 ]?.rtc_event, event );
			assert.strictEqual( records[ 0 ]?.rtc_worker, '0' );
			assert.strictEqual( records[ 0 ]?.rtc_failures, 1 );
			assert.strictEqual( records[ 0 ]?.rtc_lost_room_connections, 3 );
			assert.match( records[ 0 ]?.rtc_error.message ?? '', errorPattern );
			assert.strictEqual( await restartCount( reason ), restartsBefore + 1 );
			assert.strictEqual( await restartCount( otherReason ), otherRestartsBefore );

			// The new worker has no document. The writer subscribes again and sends its own copy.
			const rejoinedReader = await connectClient( baseUrl, 'client-rejoined' );
			writer.subscribe( room ).getText( 'content' ).insert( 0, 'after' );
			const rejoinedText = rejoinedReader.subscribe( room ).getText( 'content' );
			await waitFor( () => rejoinedText.toJSON() === 'after' );
		} );
	}

	it( 'stops the process when a worker fails after five restarts', () => {
		const child = runChild( `
			const backend = createWorkerRoomBackend( 1, { workerPath: './test-room-worker.ts' } );
			const crash = () =>
				backend.createConnection( 'crash', { ...handlers, onClose: () => setImmediate( crash ) } ).open();
			crash();
		` );
		assert.strictEqual( child.status, 1, child.stderr );

		const records = parseLogRecords( child.stderr.split( '\n' ) );
		assert.deepStrictEqual(
			records.map( record => record.rtc_failures ),
			[ 1, 2, 3, 4, 5, 6 ]
		);
		assert.match( child.stderr, /Room worker 0 was restarted 5 times in \d+ ms and failed again/ );
	} );

	it( 'does not count failures that are older than the restart window', () => {
		const child = runChild( `
			const backend = createWorkerRoomBackend( 1, { restartWindow: 1, workerPath: './test-room-worker.ts' } );
			let crashes = 0;
			const crash = () => {
				if ( crashes === 8 ) {
					process.exit( 0 );
				}
				crashes += 1;
				backend.createConnection( 'crash', { ...handlers, onClose: () => setTimeout( crash, 5 ) } ).open();
			};
			crash();
		` );
		assert.strictEqual( child.status, 0, child.stderr );
		assert.deepStrictEqual(
			parseLogRecords( child.stderr.split( '\n' ) ).map( record => record.rtc_failures ),
			[ 1, 1, 1, 1, 1, 1, 1, 1 ]
		);
	} );

	it( 'limits the heap of a worker', () => {
		const child = runChild( OUT_OF_MEMORY_SCRIPT );
		assert.strictEqual( child.status, 0, child.stderr );
		assert.ok( peakRssMb( child.stdout ) < 600, child.stdout );
		assert.match( child.stderr, /memory limit/ );
		assert.doesNotMatch( child.stderr, /--max-old-space-size is set/ );
	} );

	it( 'warns when --max-old-space-size replaces the heap limit of the workers', () => {
		// V8 applies the flag to each worker in place of the worker's own limit of
		// 128 MB. The worker grows to the size of the flag before it fails. It
		// still fails alone: the process continues and replaces the worker.
		const child = runChild( OUT_OF_MEMORY_SCRIPT, '--max-old-space-size=1000' );
		assert.strictEqual( child.status, 0, child.stderr );
		assert.ok( peakRssMb( child.stdout ) > 800, child.stdout );
		assert.match( child.stderr, /memory limit/ );
		assert.match( child.stderr, /--max-old-space-size is set/ );
	} );
} );

describe( 'server shutdown', () => {
	it( 'closes each connection with the reconnect code and stops accepting connections', async () => {
		const rtcServer = createRtcServer( { connectionTimeout: 60_000 } );
		rtcServer.server.listen( 0, '127.0.0.1' );
		await once( rtcServer.server, 'listening' );
		const port = ( rtcServer.server.address() as AddressInfo ).port;
		const client = new TestClient( 'client-shutdown', 1 );
		await client.connect( `ws://127.0.0.1:${ port }` );

		await closeRtcServer( rtcServer, 5000 );

		await waitFor( () => client.physicalCloseCode !== undefined );
		assert.strictEqual( client.physicalCloseCode, 4001 );
		assert.strictEqual( rtcServer.wss.clients.size, 0 );
		assert.strictEqual( rtcServer.server.listening, false );
	} );
} );

function updateMessage( characters: number ): Uint8Array {
	const document = new Y.Doc();
	document.getText( 'content' ).insert( 0, 'x'.repeat( characters ) );
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, MESSAGE_SYNC );
	encoding.writeVarUint( encoder, SYNC_UPDATE );
	encoding.writeVarUint8Array( encoder, Y.encodeStateAsUpdate( document ) );
	return encoding.toUint8Array( encoder );
}

describe( 'worker backpressure', () => {
	let backend: WorkerRoomBackend;
	const events = { pauses: 0, resumes: 0, closes: 0 };
	const handlers = {
		send: () => undefined,
		onClose: () => {
			events.closes += 1;
		},
		pause: () => {
			events.pauses += 1;
		},
		resume: () => {
			events.resumes += 1;
		},
	};

	// The `slow` room of the test worker takes 200 ms for each payload, and each payload has about 600 bytes.
	before( () => {
		backend = createWorkerRoomBackend( 1, {
			maxPendingBytes: 1000,
			workerPath: FAULTY_WORKER_PATH,
		} );
	} );

	afterEach( () => {
		events.pauses = 0;
		events.resumes = 0;
		events.closes = 0;
	} );

	after( () => backend.close() );

	it( 'pauses a connection above the byte limit and resumes it at half the limit', async () => {
		const payload = updateMessage( 600 );
		const connection = backend.createConnection( 'site-7/postType/slow-1', handlers );
		connection.open();

		connection.receive( payload );
		assert.strictEqual( events.pauses, 0 );
		connection.receive( payload );
		assert.strictEqual( events.pauses, 1 );
		connection.receive( payload );
		assert.strictEqual( events.pauses, 1 );
		assert.strictEqual( events.resumes, 0 );

		await waitFor( () => events.resumes === 1 );
		assert.strictEqual( events.closes, 0 );
		connection.close();
		assert.deepStrictEqual( events, { pauses: 1, resumes: 1, closes: 1 } );
	} );

	it( 'closes a connection that sends more at four times the byte limit', () => {
		const payload = updateMessage( 600 );
		const connection = backend.createConnection( 'site-7/postType/slow-2', handlers );
		connection.open();

		for ( let count = 0; count < 7; count += 1 ) {
			connection.receive( payload );
		}
		assert.strictEqual( events.closes, 0 );
		// About 4,300 bytes are pending now, which is more than four times 1,000.
		connection.receive( payload );

		// The close also ends the pause, so that the socket can read its other rooms.
		assert.deepStrictEqual( events, { pauses: 1, resumes: 1, closes: 1 } );
	} );
} );

describe( 'worker readiness and shutdown', () => {
	let backend: WorkerRoomBackend;
	let rtcServer: RtcServer;
	let port: number;

	async function startServer( options = {} ): Promise< void > {
		backend = createWorkerRoomBackend( 1, { workerPath: FAULTY_WORKER_PATH, ...options } );
		rtcServer = createRtcServer( { connectionTimeout: 60_000, roomBackend: backend } );
		rtcServer.server.listen( 0, '127.0.0.1' );
		await once( rtcServer.server, 'listening' );
		port = ( rtcServer.server.address() as AddressInfo ).port;
	}

	async function status( path: string ): Promise< number > {
		return ( await fetch( `http://127.0.0.1:${ port }${ path }` ) ).status;
	}

	async function pendingRequests(): Promise< number > {
		const values = await metricValues( 'wpvip_rtc_room_worker_pending_requests' );
		return values.reduce( ( total, value ) => total + value.value, 0 );
	}

	afterEach( async () => {
		rtcServer.wss.close();
		if ( rtcServer.server.listening ) {
			await new Promise< void >( resolve => rtcServer.server.close( () => resolve() ) );
		}
		await backend.close();
	} );

	it( 'is not ready until each worker has loaded', async () => {
		await startServer();

		// The worker thread cannot load before this first request.
		assert.strictEqual( backend.isReady(), false );
		assert.deepStrictEqual( [ await status( '/ready' ), await status( '/health' ) ], [ 503, 200 ] );

		await waitFor( () => backend.isReady() );
		assert.strictEqual( await status( '/ready' ), 200 );
	} );

	it( 'delivers an edit that waits for a worker before it closes the sockets', async () => {
		await startServer();
		const room = 'site-7/postType/slow-3';
		const writer = new TestClient( 'client-writer', 1 );
		const reader = new TestClient( 'client-reader', 2 );
		await writer.connect( `ws://127.0.0.1:${ port }` );
		await reader.connect( `ws://127.0.0.1:${ port }` );
		const writerText = writer.subscribe( room ).getText( 'content' );
		const readerText = reader.subscribe( room ).getText( 'content' );
		writerText.insert( 0, 'first' );
		await waitFor( () => readerText.toJSON() === 'first' );
		await waitFor( async () => ( await pendingRequests() ) === 0 );

		writerText.insert( 0, 'late ' );
		await waitFor( async () => ( await pendingRequests() ) > 0 );
		await closeRtcServer( rtcServer, 5000, backend );

		await waitFor( () => reader.physicalCloseCode !== undefined );
		assert.strictEqual( readerText.toJSON(), 'late first' );
		assert.deepStrictEqual(
			[ writer.physicalCloseCode, reader.physicalCloseCode ],
			[ 4001, 4001 ]
		);
	} );

	it( 'pauses a socket that sends faster than its worker and loses no edit', async () => {
		// Each edit has about 115 bytes. The five edits arrive together, so the
		// pause starts at the third, and the total stays below the close limit of 1,200.
		await startServer( { maxPendingBytes: 300 } );
		const room = 'site-7/postType/slow-4';
		const writer = new TestClient( 'client-writer', 1 );
		const reader = new TestClient( 'client-reader', 2 );
		await writer.connect( `ws://127.0.0.1:${ port }` );
		await reader.connect( `ws://127.0.0.1:${ port }` );
		let pauses = 0;
		for ( const socket of rtcServer.wss.clients ) {
			const pause = socket.pause.bind( socket );
			socket.pause = () => {
				pauses += 1;
				pause();
			};
		}
		const writerText = writer.subscribe( room ).getText( 'content' );
		const readerText = reader.subscribe( room ).getText( 'content' );

		for ( let count = 0; count < 5; count += 1 ) {
			writerText.insert( 0, 'edit '.repeat( 20 ) );
		}

		// The slow room takes 200 ms for each payload.
		await waitFor( () => readerText.toJSON() === 'edit '.repeat( 100 ), 10_000 );
		assert.ok( pauses > 0 );
		await waitFor( () => Array.from( rtcServer.wss.clients ).every( socket => ! socket.isPaused ) );
		await writer.close();
		await reader.close();
	} );
} );
