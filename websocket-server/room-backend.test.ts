import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import * as Y from 'yjs';

import { decodeMessage } from './protocol';
import { localRoomBackend, type RoomConnection } from './room-backend';

const openConnections = new Set< RoomConnection >();
let roomCounter = 0;

function nextRoom( suffix: string ): string {
	roomCounter += 1;
	return `site-${ roomCounter }/postType/${ suffix }`;
}

function syncStep1(): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, 0 ); // Sync message
	encoding.writeVarUint( encoder, 0 ); // Sync step 1
	encoding.writeVarUint8Array( encoder, Y.encodeStateVector( new Y.Doc() ) );
	return encoding.toUint8Array( encoder );
}

function openClient( room: string ) {
	const sent: Uint8Array[] = [];
	const connection = localRoomBackend.createConnection( room, {
		send: ( frame, callback ) => {
			const message = decodeMessage( frame.data );
			if ( message.type === 'data' && message.room === room ) {
				sent.push( message.payload );
			}
			callback?.();
		},
		onClose: () => {},
		pause: () => {},
		resume: () => {},
	} );
	openConnections.add( connection );
	connection.open();
	return { connection, sent };
}

afterEach( () => {
	openConnections.forEach( connection => connection.close() );
	openConnections.clear();
} );

describe( 'localRoomBackend keepalive', () => {
	it( 'sends an empty awareness keepalive every 20s to idle entity and collection rooms', t => {
		t.mock.timers.enable( { apis: [ 'setInterval' ] } );
		const entity = openClient( nextRoom( 'post-1' ) );
		const collection = openClient( nextRoom( 'post-collection' ) );
		entity.sent.length = 0; // Ignore initial SyncStep1 greeting on open.

		t.mock.timers.tick( 20_000 );
		assert.strictEqual( entity.sent.length, 1 );
		assert.strictEqual( collection.sent.length, 1 );

		t.mock.timers.tick( 20_000 );
		assert.strictEqual( entity.sent.length, 2 );
		assert.strictEqual( collection.sent.length, 2 );

		// Decode one keepalive: awareness message (1) listing zero clients ([0]).
		const [ keepalive ] = entity.sent;
		assert.ok( keepalive );
		const decoder = decoding.createDecoder( keepalive );
		assert.strictEqual( decoding.readVarUint( decoder ), 1 );
		assert.deepStrictEqual( Array.from( decoding.readVarUint8Array( decoder ) ), [ 0 ] );
		assert.strictEqual( decoding.hasContent( decoder ), false );
	} );

	it( 'resets the keepalive wait per connection and stops the timer when empty', t => {
		t.mock.timers.enable( { apis: [ 'setInterval' ] } );
		const clearTimer = t.mock.method( globalThis, 'clearInterval' );
		const room = nextRoom( 'post-collection' );
		const active = openClient( room );
		const idle = openClient( room );

		// At 15s, `active` requests sync and receives a reply; `idle` stays quiet.
		t.mock.timers.tick( 15_000 );
		active.connection.receive( syncStep1() );
		assert.strictEqual( active.sent.length, 1 );
		active.sent.length = 0;

		// At 20s total, `idle` gets its keepalive, while `active` received a message 5s ago.
		t.mock.timers.tick( 5_000 );
		assert.strictEqual( idle.sent.length, 1 );
		assert.strictEqual( active.sent.length, 0 );

		// 15s later (20s after its sync reply), `active` gets its keepalive too.
		t.mock.timers.tick( 15_000 );
		assert.strictEqual( active.sent.length, 1 );

		// Closing the last open connection stops the shared interval.
		active.connection.close();
		assert.strictEqual( clearTimer.mock.callCount(), 0 );
		idle.connection.close();
		assert.strictEqual( clearTimer.mock.callCount(), 1 );
	} );
} );
