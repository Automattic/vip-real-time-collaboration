import assert from 'node:assert';
import { describe, it } from 'node:test';

import { createHoldNotice, HOLD_NOTICE_DELAY_MS, HOLD_NOTICE_ID } from './hold-notice';

function setup() {
	const calls: unknown[][] = [];
	const notice = createHoldNotice( () => ( {
		createNotice: ( ...args: unknown[] ) => calls.push( [ 'create', ...args ] ),
		removeNotice: ( id: string ) => calls.push( [ 'remove', id ] ),
	} ) );
	return { calls, notice };
}

describe( 'hold notice', () => {
	it( 'shows nothing for a short hold', context => {
		context.mock.timers.enable( { apis: [ 'setTimeout' ] } );
		const { calls, notice } = setup();
		const room = {};
		notice.start( room );
		context.mock.timers.tick( HOLD_NOTICE_DELAY_MS - 1 );
		notice.stop( room );
		context.mock.timers.tick( HOLD_NOTICE_DELAY_MS );
		assert.deepStrictEqual( calls, [] );
	} );

	it( 'shows a snackbar for a long hold, and removes it when every room stopped holding', context => {
		context.mock.timers.enable( { apis: [ 'setTimeout' ] } );
		const { calls, notice } = setup();
		const first = {};
		const second = {};
		notice.start( first );
		notice.start( second );
		context.mock.timers.tick( HOLD_NOTICE_DELAY_MS );
		assert.deepStrictEqual( calls, [
			[
				'create',
				'info',
				'Syncing your changes…',
				{ id: HOLD_NOTICE_ID, type: 'snackbar', isDismissible: false },
			],
		] );
		notice.stop( first );
		// A room that never held changes nothing.
		notice.stop( {} );
		assert.strictEqual( calls.length, 1 );
		notice.stop( second );
		assert.deepStrictEqual( calls[ 1 ], [ 'remove', HOLD_NOTICE_ID ] );
		notice.stop( second );
		assert.strictEqual( calls.length, 2 );
	} );
} );
