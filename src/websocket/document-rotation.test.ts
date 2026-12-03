import * as decoding from 'lib0/decoding';
import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import * as Yjs from 'yjs';

import {
	CAPABILITY_ROTATION,
	decodeClientRotationMessage,
	encodeServerRotationMessage,
	ROTATION_MESSAGE_TYPE,
	type ClientRotationMessage,
} from '../../websocket-server/rotation-protocol';
import {
	createRoomRotation,
	MAX_REPLACE_ATTEMPTS,
	type DocumentRotation,
} from '../document-rotation';

import type { WebsocketProvider } from 'y-websocket';

/** A socket class that records what it sends. */
class RecordingSocket {
	public static sent: Uint8Array[] = [];

	public send( data: Uint8Array ): void {
		RecordingSocket.sent.push( data );
	}
}

function createProvider() {
	const listeners = new Map< string, ( ...args: unknown[] ) => void >();
	const provider = {
		synced: true,
		messageHandlers: [] as unknown[],
		ws: { send: ( data: Uint8Array ) => RecordingSocket.sent.push( data ) },
		on: ( event: string, listener: ( ...args: unknown[] ) => void ) =>
			listeners.set( event, listener ),
		off: ( event: string ) => listeners.delete( event ),
		emit: ( event: string, ...args: unknown[] ) => listeners.get( event )?.( ...args ),
	};
	return provider;
}

function deliver( provider: { messageHandlers: unknown[] }, payload: Uint8Array ): void {
	const decoder = decoding.createDecoder( payload );
	decoding.readVarUint( decoder );
	// eslint-disable-next-line security/detect-object-injection
	( provider.messageHandlers[ ROTATION_MESSAGE_TYPE ] as ( e: unknown, d: unknown ) => void )(
		null,
		decoder
	);
}

function setup( replace: DocumentRotation[ 'replace' ] ) {
	RecordingSocket.sent = [];
	const doc = new Yjs.Doc();
	doc.getMap( 'state' ).set( 'generation', 0 );
	const hooks: string[] = [];
	const calls: string[] = [];
	const holdChanges: boolean[] = [];
	const rotation = createRoomRotation(
		doc,
		{
			hold: () => hooks.push( 'hold' ),
			release: () => hooks.push( 'release' ),
			rebuild: () => new Uint8Array( [ 1 ] ),
			replace,
		},
		undefined,
		{
			reconnect: () => calls.push( 'reconnect' ),
			stop: () => calls.push( 'stop' ),
			onHoldChange: holding => holdChanges.push( holding ),
		}
	);
	const Socket = rotation.wrapWebSocketClass( RecordingSocket as unknown as typeof WebSocket );
	const connect = () => new ( Socket as unknown as new () => RecordingSocket )();
	const socket = connect();
	const provider = createProvider();
	const detach = rotation.attach( provider as unknown as WebsocketProvider );

	/** The hello that the next message of the connection sends, if any. */
	const nextHello = ( on: RecordingSocket = socket ): ClientRotationMessage | null => {
		RecordingSocket.sent = [];
		on.send( new Uint8Array( [ 0 ] ) );
		const first = RecordingSocket.sent[ 0 ] as Uint8Array;
		return first[ 0 ] === ROTATION_MESSAGE_TYPE ? decodeClientRotationMessage( first ) : null;
	};
	return { doc, hooks, calls, holdChanges, provider, socket, connect, nextHello, detach };
}

const replaceMessage = ( rotationId: number, missed: Uint8Array | null = null ) =>
	encodeServerRotationMessage( {
		kind: 'replace',
		rotationId,
		generation: 1,
		update: new Uint8Array( [ 1 ] ),
		missed,
	} );

describe( 'document rotation client', () => {
	it( 'keeps the edits and asks for the document again when a replacement fails', async () => {
		const { hooks, calls, provider, nextHello } = setup( () =>
			Promise.reject( new Error( 'Unusable document' ) )
		);
		assert.deepStrictEqual( nextHello(), {
			kind: 'hello',
			capabilities: CAPABILITY_ROTATION,
			unsyncedEdits: false,
			generation: 0,
			generationId: 0,
			edited: false,
			roomInstance: 0,
		} );

		deliver( provider, encodeServerRotationMessage( { kind: 'hold', rotationId: 7 } ) );
		deliver( provider, replaceMessage( 7 ) );
		await new Promise( resolve => setTimeout( resolve, 0 ) );

		assert.deepStrictEqual( hooks, [ 'hold', 'release' ] );
		assert.deepStrictEqual( calls, [ 'reconnect' ] );
		// The server stopped reading the connection, so it may not have the
		// released edits.
		assert.deepStrictEqual( nextHello(), {
			kind: 'hello',
			capabilities: CAPABILITY_ROTATION,
			unsyncedEdits: true,
			generation: 0,
			generationId: 0,
			edited: false,
			roomInstance: 0,
		} );

		// The server sends the document again, to the stale client.
		for ( let attempt = 2; attempt <= MAX_REPLACE_ATTEMPTS; attempt++ ) {
			deliver( provider, replaceMessage( 0 ) );
			// eslint-disable-next-line no-await-in-loop -- One replacement at a time.
			await new Promise( resolve => setTimeout( resolve, 0 ) );
		}
		assert.deepStrictEqual( calls, [ 'reconnect', 'reconnect', 'stop' ] );
	} );

	it( 'gives Gutenberg the missed updates, and sends nothing more of the old document', () => {
		const calls: Array< [ Uint8Array, Uint8Array | undefined ] > = [];
		const { provider, socket, nextHello } = setup( ( update, missed ) => {
			calls.push( [ update, missed ] );
			return new Promise( () => {} );
		} );
		nextHello();
		deliver( provider, encodeServerRotationMessage( { kind: 'hold', rotationId: 7 } ) );
		deliver( provider, replaceMessage( 7, new Uint8Array( [ 5, 6 ] ) ) );
		assert.deepStrictEqual( calls, [ [ new Uint8Array( [ 1 ] ), new Uint8Array( [ 5, 6 ] ) ] ] );

		// A sync message of the old document does not leave; awareness does.
		RecordingSocket.sent = [];
		socket.send( new Uint8Array( [ 0, 2, 1 ] ) );
		socket.send( new Uint8Array( [ 1, 1 ] ) );
		assert.deepStrictEqual( RecordingSocket.sent, [ new Uint8Array( [ 1, 1 ] ) ] );
	} );

	it( 'holds as a stale client without answering, until the server sends the document', () => {
		const calls: Array< Uint8Array | undefined > = [];
		const { hooks, provider, nextHello } = setup( ( _update, missed ) => {
			calls.push( missed );
			return new Promise( () => {} );
		} );
		nextHello();
		RecordingSocket.sent = [];
		deliver( provider, encodeServerRotationMessage( { kind: 'hold', rotationId: 0 } ) );
		assert.deepStrictEqual( hooks, [ 'hold' ] );
		assert.deepStrictEqual( RecordingSocket.sent, [] );

		deliver( provider, replaceMessage( 0 ) );
		assert.deepStrictEqual( calls, [ undefined ] );
		// The hold ended with the replacement, so a closed connection does
		// not release the held edits on the old document.
		provider.emit( 'connection-close' );
		assert.deepStrictEqual( hooks, [ 'hold' ] );
	} );

	it( 'says when a hold starts and ends, whatever ends it', () => {
		mock.timers.enable( { apis: [ 'setTimeout' ] } );
		try {
			const { holdChanges, provider, nextHello, detach } = setup( () => new Promise( () => {} ) );
			nextHello();
			const hold = ( rotationId: number ) =>
				deliver( provider, encodeServerRotationMessage( { kind: 'hold', rotationId } ) );
			hold( 7 );
			// A hold again, as for a tab that joined during the rotation.
			hold( 7 );
			deliver( provider, encodeServerRotationMessage( { kind: 'release', rotationId: 7 } ) );
			assert.deepStrictEqual( holdChanges, [ true, false ] );
			hold( 8 );
			provider.emit( 'connection-close' );
			hold( 9 );
			mock.timers.tick( 30_000 );
			hold( 0 );
			deliver( provider, replaceMessage( 0 ) );
			// The room unsubscribes while it holds.
			hold( 10 );
			detach();
			assert.deepStrictEqual( holdChanges, [
				...[ true, false ],
				...[ true, false ],
				...[ true, false ],
				...[ true, false ],
				...[ true, false ],
			] );
		} finally {
			mock.timers.reset();
		}
	} );

	it( 'releases once when the hold times out before the server ends it', () => {
		mock.timers.enable( { apis: [ 'setTimeout' ] } );
		try {
			const { hooks, provider, nextHello } = setup( () => Promise.resolve() );
			nextHello();
			deliver( provider, encodeServerRotationMessage( { kind: 'hold', rotationId: 7 } ) );
			mock.timers.tick( 30_000 );
			assert.deepStrictEqual( hooks, [ 'hold', 'release' ] );

			// The server's own release, or a closed connection, comes later.
			deliver( provider, encodeServerRotationMessage( { kind: 'release', rotationId: 7 } ) );
			provider.emit( 'connection-close' );
			assert.deepStrictEqual( hooks, [ 'hold', 'release' ] );
		} finally {
			mock.timers.reset();
		}
	} );

	it( 'tells the server the generation ID of its document, and when it changes', () => {
		const { doc, nextHello } = setup( () => Promise.resolve() );
		doc.transact( () => {
			doc.getMap( 'state' ).set( 'generation', 3 );
			doc.getMap( 'state' ).set( 'generationId', 42 );
		} );
		assert.deepStrictEqual( nextHello(), {
			kind: 'hello',
			capabilities: CAPABILITY_ROTATION,
			unsyncedEdits: false,
			generation: 3,
			generationId: 42,
			edited: false,
			roomInstance: 0,
		} );
		assert.strictEqual( nextHello(), null );

		// Another document with the same generation number.
		doc.getMap( 'state' ).set( 'generationId', 43 );
		assert.strictEqual( ( nextHello() as { generationId: number } ).generationId, 43 );
	} );

	it( 'tells the server about edits made while not synced', () => {
		const { doc, provider, nextHello } = setup( () => Promise.resolve() );
		const edit = ( origin: unknown ) =>
			doc.transact( () => doc.getMap( 'document' ).set( 'title', String( origin ) ), origin );

		provider.synced = false;
		// Loading a persisted document, and changes from the server, are not edits.
		edit( null );
		edit( 'syncManager' );
		edit( provider );
		assert.strictEqual( ( nextHello() as { unsyncedEdits: boolean } ).unsyncedEdits, false );

		edit( 'gutenberg' );
		assert.strictEqual( ( nextHello() as { unsyncedEdits: boolean } ).unsyncedEdits, true );

		provider.synced = true;
		provider.emit( 'sync', true );
		assert.strictEqual( ( nextHello() as { unsyncedEdits: boolean } ).unsyncedEdits, false );
		edit( 'gutenberg' );
		assert.strictEqual( nextHello(), null );
	} );

	it( 'tells the server the room instance it reached last, and whether this tab edited', () => {
		const { doc, provider, connect, nextHello } = setup( () => Promise.resolve() );
		// Each connection starts with a hello.
		const hello = () => {
			const { edited, roomInstance } = nextHello( connect() ) as {
				edited: boolean;
				roomInstance: number;
			};
			return { edited, roomInstance };
		};
		assert.deepStrictEqual( hello(), { edited: false, roomInstance: 0 } );

		deliver( provider, encodeServerRotationMessage( { kind: 'welcome', roomInstance: 77 } ) );
		// Changes from the server and the sync manager are not edits.
		doc.transact( () => doc.getMap( 'document' ).set( 'title', 'a' ), provider );
		doc.transact( () => doc.getMap( 'document' ).set( 'title', 'b' ), 'syncManager' );
		assert.deepStrictEqual( hello(), { edited: false, roomInstance: 77 } );

		doc.transact( () => doc.getMap( 'document' ).set( 'title', 'c' ), 'gutenberg' );
		assert.deepStrictEqual( hello(), { edited: true, roomInstance: 77 } );
	} );
} );
