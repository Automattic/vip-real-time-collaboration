import { doAction } from '@wordpress/hooks';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { Awareness } from 'y-protocols/awareness';
import { writeSyncStep2 } from 'y-protocols/sync';
import { WebsocketProvider } from 'y-websocket';
import * as Yjs from 'yjs';

import { decodeMessage, encodeMessage } from '../../websocket-server/protocol';
import { createWebSocketConnection } from '../websocket-client';
import { acknowledgeRoom, FakePhysicalWebSocket } from './fake-physical-websocket.test-helper';

import type { ConnectionStatus, ProviderCreator, ProviderCreatorResult } from '@/types/sync';

let authFetchCount = 0;

interface ProviderContext {
	awareness: Awareness;
	doc: Yjs.Doc;
	result: ProviderCreatorResult;
	statuses: ConnectionStatus[];
}

interface ProviderLifecycleObserver {
	cleanup: () => void;
	destroyCount: () => number;
}

class FakeDocument extends EventTarget {
	public visibilityState: DocumentVisibilityState = 'hidden';

	public setVisibility( state: DocumentVisibilityState ): void {
		this.visibilityState = state;
		this.dispatchEvent( new Event( 'visibilitychange' ) );
	}
}

function installFakeDocument(): { document: FakeDocument; restore: () => void } {
	const fakeDocument = new FakeDocument();
	Object.defineProperty( globalThis, 'document', {
		configurable: true,
		value: fakeDocument,
	} );
	return {
		document: fakeDocument,
		restore: () => {
			delete ( globalThis as { document?: Document } ).document;
		},
	};
}

let activeContexts: ProviderContext[] = [];

beforeEach( () => {
	authFetchCount = 0;
	FakePhysicalWebSocket.instances = [];
	activeContexts = [];
	// Pin the reconnect jitter to its minimum so that tests can assert exact delays.
	mock.method( Math, 'random', () => 0 );
} );

afterEach( () => {
	for ( const context of [ ...activeContexts ] ) {
		destroyProvider( context );
	}
	mock.restoreAll();
} );

async function createProvider(
	waitBeforeRetry: (
		delayInMs: number | null,
		signal?: AbortSignal
	) => Promise< void > = async () => {},
	PhysicalWebSocket: typeof WebSocket = FakePhysicalWebSocket as unknown as typeof WebSocket
): Promise< ProviderContext > {
	const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
		PhysicalWebSocket,
		fetchToken: () => {
			authFetchCount += 1;
			return Promise.resolve( `grant-${ authFetchCount }` );
		},
		waitBeforeRetry,
	} );
	return createProviderFromCreator( providerCreator, '123' );
}

async function createProviderFromCreator(
	providerCreator: ProviderCreator,
	objectId: string | null
): Promise< ProviderContext > {
	const doc = new Yjs.Doc();
	const awareness = new Awareness( doc );
	const result = await providerCreator( {
		awareness,
		objectType: 'postType/page',
		objectId,
		ydoc: doc,
		Y: Yjs,
	} );
	const statuses: ConnectionStatus[] = [];
	result.on( 'status', status => statuses.push( status ) );
	const context = { awareness, doc, result, statuses };
	activeContexts.push( context );
	return context;
}

function observeProviderLifecycle(): ProviderLifecycleObserver {
	const providers = new Set< WebsocketProvider >();
	const destroyedProviders = new Set< WebsocketProvider >();
	// Called below with an explicit provider receiver.
	// eslint-disable-next-line @typescript-eslint/unbound-method
	const originalConnect = WebsocketProvider.prototype.connect;
	// Called below with an explicit provider receiver.
	// eslint-disable-next-line @typescript-eslint/unbound-method
	const originalDestroy = WebsocketProvider.prototype.destroy;

	mock.method( WebsocketProvider.prototype, 'connect', function ( this: WebsocketProvider ) {
		providers.add( this );
		return originalConnect.call( this );
	} );
	mock.method( WebsocketProvider.prototype, 'destroy', function ( this: WebsocketProvider ) {
		destroyedProviders.add( this );
		return originalDestroy.call( this );
	} );

	return {
		destroyCount: () => destroyedProviders.size,
		cleanup: () => {
			for ( const provider of providers ) {
				if ( ! destroyedProviders.has( provider ) ) {
					originalDestroy.call( provider );
				}
			}
		},
	};
}

function destroyProvider( context: ProviderContext ): void {
	const index = activeContexts.indexOf( context );
	if ( index !== -1 ) {
		activeContexts.splice( index, 1 );
	}
	context.result.destroy();
	context.awareness.destroy();
	context.doc.destroy();
}

function acknowledgeInitialRoom( physical: FakePhysicalWebSocket ): void {
	acknowledgeRoom( physical, 'site-1/postType/page-123' );
}

// The server's SyncStep2 reply makes y-websocket report `synced`.
function emitServerSyncStep2( socket: FakePhysicalWebSocket, doc: Yjs.Doc ): void {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, 0 ); // y-websocket sync message.
	writeSyncStep2( encoder, doc );
	const payload = encoding.toUint8Array( encoder );
	socket.emitMessage(
		encodeMessage( { type: 'data', room: 'site-1/postType/page-123', payload } )
	);
}

function lastStatus( statuses: ConnectionStatus[] ): ConnectionStatus {
	const status = statuses[ statuses.length - 1 ];
	assert.ok( status );
	return status;
}

describe( 'createWebSocketConnection multiplex lifecycle', () => {
	it( 'exports the active development room as JSON and a restorable Yjs update', async t => {
		const originalEnv = process.env;
		process.env = { ...originalEnv, NODE_ENV: 'development' };
		t.after( () => {
			process.env = originalEnv;
		} );
		const debug: VIPRTCConfig[ 'debug' ] = {};
		Object.defineProperty( globalThis, 'window', {
			configurable: true,
			value: { VIP_RTC: { debug } },
		} );
		t.after( () => Reflect.deleteProperty( globalThis, 'window' ) );

		const previous = await createProvider();
		const current = await createProvider();
		destroyProvider( previous );

		const room = debug.documents?.get( 'site-1/postType/page-123' );
		assert.ok( room );
		const title = new Yjs.Text( 'Unsaved title' );
		current.doc.getMap( 'document' ).set( 'title', title );
		const expected = { title: 'Unsaved title' };
		assert.deepStrictEqual( JSON.parse( JSON.stringify( room ) ), { document: expected } );

		const restored = new Yjs.Doc();
		Yjs.applyUpdate( restored, room.toUpdate() );
		assert.deepStrictEqual( restored.getMap( 'document' ).toJSON(), expected );
		restored.destroy();

		destroyProvider( current );
		assert.strictEqual( debug.documents?.size, 0 );
	} );

	it( 'returns the provider while transient token outages retry with exponential backoff', async () => {
		mock.method( console, 'log', () => {} );
		const backoffDelays: Array< number | null > = [];
		const finishBackoffs: Array< () => void > = [];
		let fetchCount = 0;
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => {
				fetchCount += 1;
				return fetchCount <= 2
					? Promise.reject( new Error( 'temporary REST failure' ) )
					: Promise.resolve( 'fresh-grant' );
			},
			waitBeforeRetry: delayInMs =>
				new Promise( resolve => {
					backoffDelays.push( delayInMs );
					finishBackoffs.push( resolve );
				} ),
		} );

		const context = await createProviderFromCreator( providerCreator, '123' );
		assert.strictEqual( fetchCount, 1 );
		assert.strictEqual( FakePhysicalWebSocket.instances.length, 0 );

		const firstBackoff = finishBackoffs[ 0 ];
		assert.ok( firstBackoff );
		firstBackoff();
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual( fetchCount, 2 );
		assert.deepStrictEqual( backoffDelays, [ 2000, 4000 ] );

		const secondBackoff = finishBackoffs[ 1 ];
		assert.ok( secondBackoff );
		secondBackoff();
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual( fetchCount, 3 );
		assert.strictEqual( FakePhysicalWebSocket.instances.length, 1 );
		destroyProvider( context );
	} );

	it( 'surfaces repeated token-fetch failures as disconnected after background retries fail', async () => {
		const finishBackoffs: Array< () => void > = [];
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => Promise.reject( new Error( 'offline' ) ),
			waitBeforeRetry: () =>
				new Promise( resolve => {
					finishBackoffs.push( resolve );
				} ),
		} );

		const context = await createProviderFromCreator( providerCreator, '123' );
		const firstBackoff = finishBackoffs[ 0 ];
		assert.ok( firstBackoff );
		firstBackoff();
		await Promise.resolve();
		await Promise.resolve();
		const secondBackoff = finishBackoffs[ 1 ];
		assert.ok( secondBackoff );
		secondBackoff();
		await Promise.resolve();
		await Promise.resolve();

		const retryingStatus = lastStatus( context.statuses );
		assert.strictEqual( retryingStatus.status, 'disconnected' );
		assert.strictEqual( retryingStatus.error?.code, 'unknown-error' );
		assert.strictEqual( retryingStatus.willAutoRetryInMs, 8000 );
		assert.strictEqual( retryingStatus.backgroundRetriesFailed, false );

		const thirdBackoff = finishBackoffs[ 2 ];
		assert.ok( thirdBackoff );
		thirdBackoff();
		await Promise.resolve();
		await Promise.resolve();

		const exhaustedStatus = lastStatus( context.statuses );
		assert.strictEqual( exhaustedStatus.status, 'disconnected' );
		assert.strictEqual( exhaustedStatus.willAutoRetryInMs, 15000 );
		assert.strictEqual( exhaustedStatus.backgroundRetriesFailed, true );
		destroyProvider( context );
	} );

	for ( const [ description, errorFields, expectedErrorCode ] of [
		[ '401 response', { data: { status: 401 } }, 'authentication-failed' ],
		[ '403 response', { data: { status: 403 } }, 'authentication-failed' ],
		[ 'HTML 403 response', { code: 'invalid_json', data: { status: 403 } }, 'unknown-error' ],
		[ '500 response', { data: { status: 500 } }, 'unknown-error' ],
		[ 'malformed response', { data: 'invalid-data' }, 'unknown-error' ],
	] as const ) {
		it( `maps a token ${ description } to ${ expectedErrorCode }`, async () => {
			let finishBackoff = (): void => {};
			const authorizationError = Object.assign( new Error( 'Authorization failed' ), errorFields );
			const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
				PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
				fetchToken: () => Promise.reject( authorizationError ),
				waitBeforeRetry: () =>
					new Promise( resolve => {
						finishBackoff = resolve;
					} ),
			} );

			const context = await createProviderFromCreator( providerCreator, '123' );
			finishBackoff();
			await Promise.resolve();
			await Promise.resolve();

			const status = lastStatus( context.statuses );
			assert.strictEqual( status.status, 'disconnected' );
			assert.strictEqual( status.error?.code, expectedErrorCode );
			assert.strictEqual( status.backgroundRetriesFailed, false );
			destroyProvider( context );
		} );
	}

	it( 'stops auth retries at the reveal attempt after earlier socket failures', async () => {
		const finishBackoffs: Array< () => void > = [];
		const delays: Array< number | null > = [];
		let fetchCount = 0;
		const authorizationError = Object.assign( new Error( 'Authorization failed' ), {
			data: { status: 401 },
		} );
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => {
				fetchCount += 1;
				return fetchCount <= 2
					? Promise.resolve( `grant-${ fetchCount }` )
					: Promise.reject( authorizationError );
			},
			waitBeforeRetry: delayInMs =>
				new Promise( resolve => {
					delays.push( delayInMs );
					finishBackoffs.push( resolve );
				} ),
		} );

		const context = await createProviderFromCreator( providerCreator, '123' );
		const first = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( first );
		first.emitOpen();
		acknowledgeInitialRoom( first );
		first.emitClose( 1011 );
		const firstBackoff = finishBackoffs[ 0 ];
		assert.ok( firstBackoff );
		firstBackoff();
		await Promise.resolve();
		await Promise.resolve();

		const second = FakePhysicalWebSocket.instances[ 1 ];
		assert.ok( second );
		second.emitOpen();
		acknowledgeInitialRoom( second );
		second.emitClose( 1011 );
		const secondBackoff = finishBackoffs[ 1 ];
		assert.ok( secondBackoff );
		secondBackoff();
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual( fetchCount, 3 );
		const authFailure = lastStatus( context.statuses );
		assert.strictEqual( authFailure.status, 'disconnected' );
		assert.strictEqual( authFailure.error?.code, 'authentication-failed' );
		const thirdBackoff = finishBackoffs[ 2 ];
		assert.ok( thirdBackoff, 'a denial before the reveal attempt should still schedule a retry' );
		thirdBackoff();
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual( fetchCount, 4 );
		const stopped = lastStatus( context.statuses );
		assert.strictEqual( stopped.status, 'disconnected' );
		assert.strictEqual( stopped.error?.code, 'authentication-failed' );
		assert.ok( ! ( 'willAutoRetryInMs' in stopped ) );
		assert.ok( ! ( 'backgroundRetriesFailed' in stopped ) );
		assert.deepStrictEqual( delays, [ 2000, 4000, 8000, null ], 'the stop should have no delay' );
		destroyProvider( context );
	} );

	it( 'tries once per return to the tab after an auth stop', async t => {
		t.mock.timers.enable( { apis: [ 'setTimeout', 'Date' ] } );
		const fakeDoc = installFakeDocument();
		const denial = Object.assign( new Error( 'Authorization failed' ), {
			data: { status: 403 },
		} );
		let context: ProviderContext | undefined;
		const flush = (): Promise< void > => new Promise( resolve => setImmediate( resolve ) );
		const advance = async ( timeInMs: number ): Promise< void > => {
			t.mock.timers.tick( timeInMs );
			await flush();
		};
		const returnToTab = async (): Promise< void > => {
			fakeDoc.document.setVisibility( 'hidden' );
			t.mock.timers.tick( 2000 );
			fakeDoc.document.setVisibility( 'visible' );
			await flush();
		};
		try {
			// Omit waitBeforeRetry so this exercises the real wait.
			const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
				PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
				fetchToken: () => {
					authFetchCount += 1;
					return authFetchCount <= 5 ? Promise.reject( denial ) : Promise.resolve( 'fresh-grant' );
				},
			} );
			context = await createProviderFromCreator( providerCreator, '123' );
			await advance( 2000 );
			await advance( 4000 );
			await advance( 8000 );
			assert.strictEqual( authFetchCount, 4 );

			// No timer ends the stop.
			await advance( 60 * 60 * 1000 );
			assert.strictEqual( authFetchCount, 4 );

			// Still denied: one try, then another stop.
			const statusCount = context.statuses.length;
			await returnToTab();
			await advance( 60 * 60 * 1000 );
			assert.strictEqual( authFetchCount, 5 );
			assert.strictEqual( context.statuses.length, statusCount + 1 );
			const stoppedAgain = lastStatus( context.statuses );
			assert.strictEqual( stoppedAgain.status, 'disconnected' );
			assert.strictEqual( stoppedAgain.error?.code, 'authentication-failed' );
			assert.ok( ! ( 'willAutoRetryInMs' in stoppedAgain ) );

			// Logged in again: the room connects.
			await returnToTab();
			assert.strictEqual( authFetchCount, 6 );
			assert.strictEqual( FakePhysicalWebSocket.instances.length, 1 );
		} finally {
			if ( context !== undefined ) {
				destroyProvider( context );
			}
			fakeDoc.restore();
			t.mock.timers.reset();
		}
	} );

	it( 'keeps a token failure visible until the recovered room syncs', async () => {
		const finishBackoffs: Array< () => void > = [];
		let fetchCount = 0;
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => {
				fetchCount += 1;
				return fetchCount <= 2
					? Promise.reject( new Error( 'offline' ) )
					: Promise.resolve( 'fresh-grant' );
			},
			waitBeforeRetry: () =>
				new Promise( resolve => {
					finishBackoffs.push( resolve );
				} ),
		} );

		const context = await createProviderFromCreator( providerCreator, '123' );
		const firstBackoff = finishBackoffs[ 0 ];
		assert.ok( firstBackoff );
		firstBackoff();
		await Promise.resolve();
		await Promise.resolve();
		assert.strictEqual( lastStatus( context.statuses ).status, 'disconnected' );
		const statusCount = context.statuses.length;

		const secondBackoff = finishBackoffs[ 1 ];
		assert.ok( secondBackoff );
		secondBackoff();
		await Promise.resolve();
		await Promise.resolve();
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );
		physical.emitOpen();
		acknowledgeInitialRoom( physical );
		assert.deepStrictEqual( context.statuses.slice( statusCount ), [] );

		emitServerSyncStep2( physical, context.doc );
		assert.deepStrictEqual( context.statuses.slice( statusCount ), [ { status: 'connected' } ] );
		destroyProvider( context );
	} );

	it( 'does not reconnect after teardown during an in-flight token request', async () => {
		let resolveToken = ( _grant: string ): void => {};
		const inFlightToken = new Promise< string >( resolve => {
			resolveToken = resolve;
		} );
		let fetchCount = 0;
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => {
				fetchCount += 1;
				return fetchCount === 1 ? Promise.resolve( 'initial-grant' ) : inFlightToken;
			},
			waitBeforeRetry: async () => {},
		} );
		const context = await createProviderFromCreator( providerCreator, '123' );
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );
		physical.emitOpen();
		acknowledgeInitialRoom( physical );

		physical.emitClose( 1011 );
		await Promise.resolve();
		await Promise.resolve();
		assert.strictEqual( fetchCount, 2 );

		destroyProvider( context );
		resolveToken( 'stale-grant' );
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual( FakePhysicalWebSocket.instances.length, 1 );
	} );

	it( 'subscribes every provider over one physical socket regardless of bootstrap grant', async () => {
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => {
				authFetchCount += 1;
				return Promise.resolve( `grant-${ authFetchCount }` );
			},
			waitBeforeRetry: async () => {},
		} );
		await createProviderFromCreator( providerCreator, '123' );
		await createProviderFromCreator( providerCreator, '456' );

		assert.strictEqual( FakePhysicalWebSocket.instances.length, 1 );
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );
		physical.emitOpen();
		assert.deepStrictEqual( physical.sent.map( decodeMessage ), [
			{
				type: 'subscribe',
				room: 'site-1/postType/page-123',
				grant: 'grant-1',
			},
			{
				type: 'subscribe',
				room: 'site-1/postType/page-456',
				grant: 'grant-2',
			},
		] );
	} );

	it( 'gates real y-websocket open and initial sync send on subscribed', async () => {
		const context = await createProvider();
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );

		physical.emitOpen();
		assert.deepStrictEqual( physical.sent.map( decodeMessage ), [
			{
				type: 'subscribe',
				room: 'site-1/postType/page-123',
				grant: 'grant-1',
			},
		] );

		acknowledgeInitialRoom( physical );
		assert.strictEqual( context.statuses[ 0 ]?.status, 'connected' );
		const firstMessage = decodeMessage( physical.sent[ 1 ] ?? new Uint8Array() );
		assert.strictEqual( firstMessage.type, 'data' );
		assert.strictEqual( firstMessage.room, 'site-1/postType/page-123' );
		assert.ok( firstMessage.type === 'data' && firstMessage.payload.length > 0 );

		destroyProvider( context );
	} );

	it( 'reports only connected post rooms on the heartbeat', async () => {
		const sendHeartbeat = (): Record< string, unknown > => {
			const data: Record< string, unknown > = {};
			doAction( 'heartbeat.send', data );
			return data;
		};
		assert.deepStrictEqual( sendHeartbeat(), {} );

		// The rooms are not connected until the server acknowledges them.
		const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
			PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
			fetchToken: () => Promise.resolve( 'grant' ),
		} );
		const context = await createProviderFromCreator( providerCreator, '123' );
		// A collection room has no post ID, so the heartbeat never reports it.
		await createProviderFromCreator( providerCreator, null );
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );
		physical.emitOpen();
		assert.deepStrictEqual( sendHeartbeat(), {} );

		acknowledgeInitialRoom( physical );
		acknowledgeRoom( physical, 'site-1/postType/page-collection' );
		assert.deepStrictEqual( sendHeartbeat(), { vip_rtc_rooms: [ 123 ] } );

		destroyProvider( context );
		assert.deepStrictEqual( sendHeartbeat(), {} );
	} );

	it( 'keeps the collaborator-limit error on retry until the server syncs', async () => {
		const context = await createProvider();
		const rejected = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( rejected );
		rejected.emitOpen();
		rejected.emitClose( 4003 );
		const limitStatus = lastStatus( context.statuses );
		assert.strictEqual( limitStatus.status, 'disconnected' );
		assert.strictEqual( limitStatus.error?.code, 'collaborator-limit-exceeded' );
		const statusesBeforeRetry = context.statuses.length;
		await Promise.resolve();
		await Promise.resolve();

		// A raw open (and room acknowledgment) must not clear the error.
		const retry = FakePhysicalWebSocket.instances[ 1 ];
		assert.ok( retry );
		retry.emitOpen();
		acknowledgeInitialRoom( retry );
		assert.deepStrictEqual( context.statuses.slice( statusesBeforeRetry ), [] );

		// Only a real sync clears the error, with exactly one event.
		emitServerSyncStep2( retry, context.doc );
		assert.deepStrictEqual( context.statuses.slice( statusesBeforeRetry ), [
			{ status: 'connected' },
		] );
	} );

	it( 'keeps a non-limit error and its retry metadata while the retry connects', async () => {
		const context = await createProvider();
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );
		physical.emitOpen();
		acknowledgeInitialRoom( physical );

		physical.emitClose( 4001 );
		const expired = lastStatus( context.statuses );
		assert.strictEqual( expired.status, 'disconnected' );
		assert.strictEqual( expired.error?.code, 'connection-expired' );
		assert.strictEqual( expired.willAutoRetryInMs, 2000 );
		assert.strictEqual( expired.backgroundRetriesFailed, false );
		const statusesBeforeRetry = context.statuses.length;
		await Promise.resolve();
		await Promise.resolve();

		const retry = FakePhysicalWebSocket.instances[ 1 ];
		assert.ok( retry );
		retry.emitOpen();
		acknowledgeInitialRoom( retry );
		assert.deepStrictEqual( context.statuses.slice( statusesBeforeRetry ), [] );
	} );

	it( 'does not advertise retry after a terminal physical close', async t => {
		t.mock.timers.enable( { apis: [ 'setTimeout' ] } );
		let context: ProviderContext | undefined;
		try {
			context = await createProvider();
			const physical = FakePhysicalWebSocket.instances[ 0 ];
			assert.ok( physical );
			physical.emitOpen();
			acknowledgeInitialRoom( physical );

			physical.emitClose( 1002 );

			const status = lastStatus( context.statuses );
			assert.strictEqual( status.status, 'disconnected' );
			assert.strictEqual( status.error?.code, 'unknown-error' );
			assert.ok( ! ( 'willAutoRetryInMs' in status ) );
			assert.ok( ! ( 'backgroundRetriesFailed' in status ) );
			await Promise.resolve();
			await Promise.resolve();
			t.mock.timers.tick( 101 );
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual( authFetchCount, 1 );
			assert.strictEqual( FakePhysicalWebSocket.instances.length, 1 );
		} finally {
			if ( context !== undefined ) {
				destroyProvider( context );
			}
			t.mock.timers.reset();
		}
	} );

	it( 'treats room 4002 as terminal unknown instead of a physical modal error', async () => {
		const context = await createProvider();
		try {
			const physical = FakePhysicalWebSocket.instances[ 0 ];
			assert.ok( physical );
			physical.emitOpen();
			acknowledgeInitialRoom( physical );

			physical.emitMessage(
				encodeMessage( {
					type: 'room_closed',
					room: 'site-1/postType/page-123',
					code: 4002,
				} )
			);

			const status = lastStatus( context.statuses );
			assert.strictEqual( status.status, 'disconnected' );
			assert.strictEqual( status.error?.code, 'unknown-error' );
			assert.ok( ! ( 'willAutoRetryInMs' in status ) );
			assert.ok( ! ( 'backgroundRetriesFailed' in status ) );
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual( authFetchCount, 1 );
		} finally {
			destroyProvider( context );
		}
	} );

	it( 'cancels a pending room retry when the provider is destroyed during backoff', async () => {
		let finishBackoff = (): void => {};
		let retrySignal: AbortSignal | undefined;
		const backoff = new Promise< void >( resolve => {
			finishBackoff = resolve;
		} );
		const context = await createProvider( ( _delayInMs, signal ) => {
			retrySignal = signal;
			return backoff;
		} );
		const physical = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( physical );
		physical.emitOpen();
		acknowledgeInitialRoom( physical );
		physical.emitMessage(
			encodeMessage( {
				type: 'room_closed',
				room: 'site-1/postType/page-123',
				code: 4005,
			} )
		);

		const statusCountBeforeDestroy = context.statuses.length;
		const status = lastStatus( context.statuses );
		assert.strictEqual( status.status, 'disconnected' );
		assert.strictEqual( status.error?.code, 'unknown-error' );
		assert.strictEqual( status.willAutoRetryInMs, 2000 );
		assert.strictEqual( retrySignal?.aborted, false );
		destroyProvider( context );
		assert.strictEqual( retrySignal?.aborted, true );
		finishBackoff();
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual( authFetchCount, 1 );
		assert.strictEqual( FakePhysicalWebSocket.instances.length, 1 );
		assert.strictEqual( context.statuses.length, statusCountBeforeDestroy );
	} );

	it( 'disposes a provider when initial physical construction is fatal', async () => {
		class ThrowingPhysicalWebSocket extends FakePhysicalWebSocket {
			public constructor( url: string | URL, protocols?: string | string[] ) {
				super( url, protocols );
				throw new Error( 'physical construction failed' );
			}
		}

		mock.method( console, 'log', () => {} );
		const lifecycle = observeProviderLifecycle();
		try {
			const context = await createProvider(
				async () => {},
				ThrowingPhysicalWebSocket as unknown as typeof WebSocket
			);

			assert.strictEqual( lifecycle.destroyCount(), 1 );
			assert.strictEqual( authFetchCount, 1 );
			destroyProvider( context );
		} finally {
			lifecycle.cleanup();
		}
	} );

	it( 'disposes a returned provider when background physical construction is fatal', async () => {
		class FailingReplacementWebSocket extends FakePhysicalWebSocket {
			public static constructions = 0;

			public constructor( url: string | URL, protocols?: string | string[] ) {
				FailingReplacementWebSocket.constructions += 1;
				if ( FailingReplacementWebSocket.constructions === 2 ) {
					throw new Error( 'replacement construction failed' );
				}
				super( url, protocols );
			}
		}

		mock.method( console, 'log', () => {} );
		const lifecycle = observeProviderLifecycle();
		try {
			const context = await createProvider(
				async () => {},
				FailingReplacementWebSocket as unknown as typeof WebSocket
			);
			const physical = FakePhysicalWebSocket.instances[ 0 ];
			assert.ok( physical );
			physical.emitOpen();
			acknowledgeInitialRoom( physical );
			physical.emitClose( 1011 );
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			assert.strictEqual( lifecycle.destroyCount(), 1 );
			assert.strictEqual( authFetchCount, 2 );
			context.result.destroy();
			assert.strictEqual( lifecycle.destroyCount(), 1 );
			destroyProvider( context );
		} finally {
			lifecycle.cleanup();
		}
	} );

	it( 'resets retry attempts only after a reconnected room stays synced', async t => {
		t.mock.timers.enable( { apis: [ 'Date' ], now: Date.now() } );
		const context = await createProvider();

		// Disconnect twice without syncing so backoff escalates from 2s to 4s.
		const first = FakePhysicalWebSocket.instances[ 0 ];
		assert.ok( first );
		first.emitOpen();
		acknowledgeInitialRoom( first );
		first.emitClose( 1011 );
		await Promise.resolve();
		await Promise.resolve();

		const second = FakePhysicalWebSocket.instances[ 1 ];
		assert.ok( second );
		second.emitOpen();
		acknowledgeInitialRoom( second );
		second.emitClose( 1011 );
		const secondStatus = lastStatus( context.statuses );
		assert.strictEqual( secondStatus.status, 'disconnected' );
		assert.strictEqual( secondStatus.willAutoRetryInMs, 4000 );
		await Promise.resolve();
		await Promise.resolve();

		// A room closed before it stays synced for 2s keeps backing off.
		const third = FakePhysicalWebSocket.instances[ 2 ];
		assert.ok( third );
		third.emitOpen();
		acknowledgeInitialRoom( third );
		emitServerSyncStep2( third, context.doc );
		t.mock.timers.tick( 1999 );
		third.emitClose( 1011 );
		const statusAfterQuickClose = lastStatus( context.statuses );
		assert.strictEqual( statusAfterQuickClose.status, 'disconnected' );
		assert.strictEqual( statusAfterQuickClose.willAutoRetryInMs, 8000 );
		await Promise.resolve();
		await Promise.resolve();

		// A room that stays synced for 2s resets backoff to the 2s base delay.
		const fourth = FakePhysicalWebSocket.instances[ 3 ];
		assert.ok( fourth );
		fourth.emitOpen();
		acknowledgeInitialRoom( fourth );
		emitServerSyncStep2( fourth, context.doc );
		t.mock.timers.tick( 2000 );
		fourth.emitClose( 1011 );

		const statusAfterStableSync = lastStatus( context.statuses );
		assert.strictEqual( statusAfterStableSync.status, 'disconnected' );
		assert.strictEqual( statusAfterStableSync.willAutoRetryInMs, 2000 );
		assert.strictEqual( statusAfterStableSync.backgroundRetriesFailed, false );
	} );

	it( 'wakes a pending retry on visibilitychange after the minimum retry gap', async t => {
		t.mock.timers.enable( { apis: [ 'setTimeout', 'Date' ] } );
		const fakeDoc = installFakeDocument();
		let context: ProviderContext | undefined;
		try {
			// Omit waitBeforeRetry so this exercises the real abortable backoff timer.
			const providerCreator = createWebSocketConnection( 'wss://example.test/_ws/', {
				PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
				fetchToken: () => {
					authFetchCount += 1;
					return Promise.resolve( `grant-${ authFetchCount }` );
				},
			} );
			context = await createProviderFromCreator( providerCreator, '123' );

			// Fail twice so the provider enters a 4s backoff wait.
			FakePhysicalWebSocket.instances[ 0 ]?.emitClose( 1011 );
			t.mock.timers.tick( 2000 );
			await Promise.resolve();
			await Promise.resolve();

			FakePhysicalWebSocket.instances[ 1 ]?.emitClose( 1011 );
			const secondStatus = lastStatus( context.statuses );
			assert.strictEqual( secondStatus.status, 'disconnected' );
			assert.strictEqual( secondStatus.willAutoRetryInMs, 4000 );

			// Returning after only 1s (< 2s minimum gap) must not bypass backoff.
			t.mock.timers.tick( 1000 );
			fakeDoc.document.setVisibility( 'visible' );
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual( authFetchCount, 2 );

			// Returning once 2s have elapsed wakes the 4s wait immediately.
			fakeDoc.document.setVisibility( 'hidden' );
			t.mock.timers.tick( 1000 );
			fakeDoc.document.setVisibility( 'visible' );
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual( authFetchCount, 3 );
			assert.strictEqual( FakePhysicalWebSocket.instances.length, 3 );
		} finally {
			if ( context !== undefined ) {
				destroyProvider( context );
			}
			fakeDoc.restore();
			t.mock.timers.reset();
		}
	} );
} );
