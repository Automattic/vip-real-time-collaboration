import './test-env';

import assert from 'node:assert';
import { beforeEach, describe, it } from 'node:test';

import {
	clearRoomVisitors,
	recordRoomJoin,
	recordRoomLeave,
	wasInRoomBeforeReset,
} from './room-visitors';

const ROOM = 'site-7/postType/post-1';
const DAY_MS = 24 * 60 * 60 * 1000;

describe( 'room visitors', () => {
	beforeEach( () => {
		clearRoomVisitors();
	} );

	it( 'does not report a page load in a room that was not reset', () => {
		recordRoomJoin( ROOM, 'tab-1' );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-1' ), false );
	} );

	it( 'reports each page load that the reset closed', () => {
		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomJoin( ROOM, 'tab-2' );

		recordRoomLeave( ROOM, 'tab-1', true );
		recordRoomLeave( ROOM, 'tab-2', true );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-1' ), true );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-2' ), true );
	} );

	it( 'reports a page load that joined earlier and was not connected at the reset', () => {
		recordRoomJoin( ROOM, 'tab-asleep' );
		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomLeave( ROOM, 'tab-asleep', false );

		recordRoomLeave( ROOM, 'tab-1', true );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-asleep' ), true );
	} );

	it( 'does not report a page load that joined after the reset', () => {
		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomJoin( ROOM, 'tab-2' );
		// With room workers, a new tab can join before the main thread learns of
		// each connection that the reset closed.
		recordRoomLeave( ROOM, 'tab-1', true );
		recordRoomJoin( ROOM, 'tab-reloaded' );
		recordRoomLeave( ROOM, 'tab-2', true );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-reloaded' ), false );

		// The new tab leaves and joins again later.
		recordRoomLeave( ROOM, 'tab-reloaded', false );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-reloaded' ), false );
	} );

	it( 'does not report a page load in another room', () => {
		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomJoin( 'site-7/postType/post-2', 'tab-1' );

		recordRoomLeave( ROOM, 'tab-1', true );

		assert.strictEqual( wasInRoomBeforeReset( 'site-7/postType/post-2', 'tab-1' ), false );
	} );

	it( 'forgets the visitors of a room when its last connection closes without a reset', () => {
		recordRoomJoin( ROOM, 'tab-asleep' );
		recordRoomLeave( ROOM, 'tab-asleep', false );

		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomLeave( ROOM, 'tab-1', true );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-asleep' ), false );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-1' ), true );
	} );

	it( 'keeps the page loads of an earlier reset of the same room', () => {
		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomLeave( ROOM, 'tab-1', true );
		recordRoomJoin( ROOM, 'tab-2' );
		recordRoomLeave( ROOM, 'tab-2', true );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-1' ), true );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-2' ), true );
	} );

	it( 'forgets a reset after one day', testContext => {
		testContext.mock.timers.enable( { apis: [ 'setTimeout' ] } );
		recordRoomJoin( ROOM, 'tab-1' );
		recordRoomLeave( ROOM, 'tab-1', true );

		testContext.mock.timers.tick( DAY_MS - 1 );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-1' ), true );

		testContext.mock.timers.tick( 1 );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-1' ), false );
	} );

	it( 'does not record a collection room or a connection without a client ID', () => {
		const collectionRoom = 'site-7/postType/post-collection';
		recordRoomJoin( collectionRoom, 'tab-1' );
		recordRoomLeave( collectionRoom, 'tab-1', true );
		recordRoomJoin( ROOM, '' );
		recordRoomLeave( ROOM, '', true );

		assert.strictEqual( wasInRoomBeforeReset( collectionRoom, 'tab-1' ), false );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, '' ), false );
	} );

	it( 'forgets the oldest page loads that are not connected when a room has too many', () => {
		recordRoomJoin( ROOM, 'tab-connected' );
		for ( let index = 0; index < 10_001; index += 1 ) {
			recordRoomJoin( ROOM, `tab-${ index }` );
			recordRoomLeave( ROOM, `tab-${ index }`, false );
		}

		recordRoomLeave( ROOM, 'tab-connected', true );

		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-0' ), false );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-10000' ), true );
		assert.strictEqual( wasInRoomBeforeReset( ROOM, 'tab-connected' ), true );
	} );
} );
