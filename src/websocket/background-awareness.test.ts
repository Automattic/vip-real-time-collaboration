import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { describe, it, type TestContext } from 'node:test';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { writeSyncStep2 } from 'y-protocols/sync';
import { messageAwareness, messageSync } from 'y-websocket';
import * as Yjs from 'yjs';

import { decodeMessage, encodeMessage } from '../../websocket-server/protocol';
import { createWebSocketConnection } from '../websocket-client';
import { acknowledgeRoom, FakePhysicalWebSocket } from './fake-physical-websocket.test-helper';

const KEEPALIVE = Uint8Array.of( 1, 1, 0 );

function countAwarenessSends( socket: FakePhysicalWebSocket ): number {
	return socket.sent.filter( raw => {
		const msg = decodeMessage( raw );
		return msg.type === 'data' && msg.payload[ 0 ] === messageAwareness;
	} ).length;
}

function encodePeerJoin(): Uint8Array {
	const peerDoc = new Yjs.Doc();
	const peerAwareness = new Awareness( peerDoc );
	peerAwareness.setLocalState( { user: 'peer' } );
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, messageAwareness );
	encoding.writeVarUint8Array(
		encoder,
		encodeAwarenessUpdate( peerAwareness, [ peerDoc.clientID ] )
	);
	peerAwareness.destroy();
	peerDoc.destroy();
	return encoding.toUint8Array( encoder );
}

async function openRoom(
	t: TestContext,
	objectType: string,
	objectId: string | null,
	room: string
) {
	t.mock.timers.enable( { apis: [ 'Date' ] } );
	FakePhysicalWebSocket.instances = [];
	let visibility: DocumentVisibilityState = 'hidden';
	Object.defineProperty( globalThis, 'document', {
		configurable: true,
		value: {
			get visibilityState() {
				return visibility;
			},
			addEventListener: () => {},
			removeEventListener: () => {},
		},
	} );

	const doc = new Yjs.Doc();
	const awareness = new Awareness( doc );
	awareness.setLocalState( { user: 'local' } );
	let destroyProvider = (): void => {};

	t.after( () => {
		destroyProvider();
		awareness.destroy();
		doc.destroy();
		delete ( globalThis as { document?: Document } ).document;
		t.mock.timers.reset();
	} );

	const creator = createWebSocketConnection( 'wss://example.test/_ws/', {
		PhysicalWebSocket: FakePhysicalWebSocket as unknown as typeof WebSocket,
		fetchToken: () => Promise.resolve( 'grant-1' ),
	} );
	const provider = await creator( { awareness, objectType, objectId, ydoc: doc, Y: Yjs } );
	destroyProvider = () => provider.destroy();

	const socket = FakePhysicalWebSocket.instances[ 0 ];
	assert.ok( socket );
	socket.emitOpen();
	acknowledgeRoom( socket, room );

	return {
		doc,
		awareness,
		socket,
		setVisibility: ( state: DocumentVisibilityState ) => {
			visibility = state;
		},
		receive: ( payload: Uint8Array ) =>
			socket.emitMessage( encodeMessage( { type: 'data', room, payload } ) ),
	};
}

describe( 'background awareness renewal', () => {
	it( 'renews awareness on inbound frames only in hidden shared entity rooms after 7s', async t => {
		const room = await openRoom( t, 'postType/page', '123', 'site-1/postType/page-123' );
		const baseCount = countAwarenessSends( room.socket );

		// Solo hidden room stays quiet on keepalives.
		t.mock.timers.tick( 8_000 );
		room.receive( KEEPALIVE );
		assert.strictEqual( countAwarenessSends( room.socket ), baseCount );

		// Peer joins while visible: keepalive must not trigger background renewal.
		room.setVisibility( 'visible' );
		room.receive( encodePeerJoin() );
		const afterJoin = countAwarenessSends( room.socket );
		t.mock.timers.tick( 8_000 );
		room.receive( KEEPALIVE );
		assert.strictEqual( countAwarenessSends( room.socket ), afterJoin );

		// Hidden with a peer: keepalive renews awareness without emitting `change`.
		let changeEvents = 0;
		room.awareness.on( 'change', () => {
			changeEvents += 1;
		} );
		room.setVisibility( 'hidden' );
		room.receive( KEEPALIVE );
		assert.strictEqual( countAwarenessSends( room.socket ), afterJoin + 1 );
		assert.strictEqual( changeEvents, 0 );

		// Sync frame before 7s is throttled; at 7s it renews again.
		const sync = encoding.createEncoder();
		encoding.writeVarUint( sync, messageSync );
		writeSyncStep2( sync, room.doc );
		const syncFrame = encoding.toUint8Array( sync );

		t.mock.timers.tick( 3_000 );
		room.receive( syncFrame );
		assert.strictEqual( countAwarenessSends( room.socket ), afterJoin + 1 );

		t.mock.timers.tick( 4_000 );
		room.receive( syncFrame );
		assert.strictEqual( countAwarenessSends( room.socket ), afterJoin + 2 );
	} );

	it( 'does not renew awareness on collection rooms even when peers are present', async t => {
		const room = await openRoom( t, 'root/comment', null, 'site-1/root/comment-collection' );

		// Simulate a second same-browser tab seen via BroadcastChannel.
		room.receive( encodePeerJoin() );
		const afterJoin = countAwarenessSends( room.socket );

		t.mock.timers.tick( 8_000 );
		room.receive( KEEPALIVE );
		assert.strictEqual( countAwarenessSends( room.socket ), afterJoin );
	} );
} );
