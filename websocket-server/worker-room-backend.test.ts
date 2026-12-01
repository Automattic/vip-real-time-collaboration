import './test-env';

import { docs } from '@y/websocket-server/utils';
import jwt from 'jsonwebtoken';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { once } from 'node:events';
import { after, afterEach, before, describe, it } from 'node:test';
import { register } from 'prom-client';
import { WebSocket } from 'ws';
import * as Y from 'yjs';

import { JWT_SECRET } from './config';
import { decodeMessage, encodeMessage, MULTIPLEX_SUBPROTOCOL } from './protocol';
import { localRoomBackend, type RoomBackend } from './room-backend';
import { createRtcServer, type RtcServer } from './server';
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
	private socket!: WebSocket;

	public constructor(
		private readonly clientId: string,
		private readonly userId: number
	) {}

	public async connect( baseUrl: string ): Promise< void > {
		const auth = grant( roomAt( 0 ), this.clientId, this.userId );
		this.socket = new WebSocket( `${ baseUrl }/_ws/vip-rtc?auth=${ auth }`, MULTIPLEX_SUBPROTOCOL );
		this.socket.on( 'message', data => this.handleMessage( data as Uint8Array ) );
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

describe( 'health endpoints', () => {
	async function healthStatus( roomBackend: RoomBackend ): Promise< number[] > {
		const { server } = createRtcServer( { connectionTimeout: 60_000, roomBackend } );
		server.listen( 0, '127.0.0.1' );
		await once( server, 'listening' );
		const baseUrl = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }`;
		try {
			const responses = await Promise.all(
				[ '/cache-healthcheck', '/health', '/ready' ].map( path =>
					fetch( `${ baseUrl }${ path }` )
				)
			);
			return responses.map( response => response.status );
		} finally {
			await new Promise< void >( resolve => server.close( () => resolve() ) );
		}
	}

	it( 'returns 200 when the room workers are not stalled', async () => {
		const backend = createWorkerRoomBackend( WORKER_COUNT );
		try {
			assert.deepStrictEqual( await healthStatus( backend ), [ 200, 200, 200 ] );
		} finally {
			await backend.close();
		}
	} );

	it( 'returns 503 when the room backend is not healthy', async () => {
		const backend: RoomBackend = { ...localRoomBackend, isHealthy: () => false };
		assert.deepStrictEqual( await healthStatus( backend ), [ 503, 503, 503 ] );
	} );
} );
