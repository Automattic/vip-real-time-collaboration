import './test-env';

import { docs } from '@y/websocket-server/utils';
import jwt from 'jsonwebtoken';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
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

async function waitFor( condition: () => boolean | Promise< boolean > ): Promise< void > {
	for ( let attempt = 0; attempt < 400; attempt += 1 ) {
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
		}
	}
}

async function metricValues( name: string ): Promise< Array< { value: number; labels: object } > > {
	const metric = register.getSingleMetric( name );
	assert.ok( metric );
	return ( await metric.get() ).values;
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
	level: string;
	event: string;
	worker: string;
	failures: number;
	lost_room_connections: number;
	error: { message: string };
}

function parseLogRecords( lines: string[] ): WorkerLogRecord[] {
	return lines
		.filter( line => line.startsWith( '{"timestamp":' ) )
		.map( line => JSON.parse( line ) as WorkerLogRecord );
}

describe( 'worker replacement', () => {
	let backend: WorkerRoomBackend;
	let rtcServer: RtcServer;
	let logLines: string[];
	const testClients: TestClient[] = [];

	// One worker, so that the faulty room and the healthy room share it.
	async function startServer( stallTimeout?: number ): Promise< string > {
		logLines = [];
		mock.method( fs, 'writeSync', ( _fd: number, line: string ) => {
			logLines.push( line );
			return Buffer.byteLength( line );
		} );
		backend = createWorkerRoomBackend( 1, { stallTimeout, workerPath: FAULTY_WORKER_PATH } );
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

	for ( const [ fault, event, stallTimeout ] of [
		[ 'crash', 'room_worker_failed', undefined ],
		[ 'stall', 'room_worker_stalled', 1500 ],
	] as const ) {
		it( `replaces a worker after a ${ fault } and lets its clients subscribe again`, async () => {
			const baseUrl = await startServer( stallTimeout );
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
			assert.strictEqual( records[ 0 ]?.event, event );
			assert.strictEqual( records[ 0 ]?.worker, '0' );
			assert.strictEqual( records[ 0 ]?.failures, 1 );
			assert.strictEqual( records[ 0 ]?.lost_room_connections, 3 );

			// The new worker has no document. The writer subscribes again and sends its own copy.
			const rejoinedReader = await connectClient( baseUrl, 'client-rejoined' );
			writer.subscribe( room ).getText( 'content' ).insert( 0, 'after' );
			const rejoinedText = rejoinedReader.subscribe( room ).getText( 'content' );
			await waitFor( () => rejoinedText.toJSON() === 'after' );
		} );
	}

	it( 'stops the process when a worker fails after five restarts', () => {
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
				const backend = createWorkerRoomBackend( 1, { workerPath: './test-room-worker.ts' } );
				const crash = () =>
					backend.createConnection( 'crash', { send() {}, onClose: () => setImmediate( crash ) } ).open();
				crash();
				`,
			],
			{
				cwd: __dirname,
				encoding: 'utf8',
				timeout: 30_000,
				env: { ...process.env, NODE_OPTIONS: '' },
			}
		);
		assert.ifError( child.error );
		assert.strictEqual( child.status, 1, child.stderr );

		const records = parseLogRecords( child.stderr.split( '\n' ) );
		assert.deepStrictEqual(
			records.map( record => record.failures ),
			[ 1, 2, 3, 4, 5, 6 ]
		);
		assert.match( child.stderr, /Room worker 0 was restarted 5 times and failed again/ );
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
