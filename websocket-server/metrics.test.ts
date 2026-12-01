import assert from 'node:assert';
import { it } from 'node:test';
import { register } from 'prom-client';

import { createMetricsServer, getMessageType, getRoomLabels } from './metrics';

import type { ProtocolMessage } from './protocol';

it( 'registers default Node.js metrics once', () => {
	createMetricsServer();
	createMetricsServer();

	assert.ok( register.getSingleMetric( 'nodejs_heap_size_used_bytes' ) );
} );

it( 'labels data messages by the y-websocket message type in their payload', () => {
	const cases: Array< [ number[], string ] > = [
		[ [ 0, 0, 5 ], 'sync_step1' ],
		[ [ 0, 1, 5 ], 'sync_step2' ],
		[ [ 0, 2, 5 ], 'update' ],
		[ [ 1, 5 ], 'awareness' ],
		[ [ 0, 9 ], 'other' ],
	];

	for ( const [ bytes, expected ] of cases ) {
		const message: ProtocolMessage = {
			type: 'data',
			room: 'room',
			payload: Uint8Array.from( bytes ),
		};
		assert.strictEqual( getMessageType( message ), expected );
	}
} );

it( 'labels rooms with a fixed set of kinds', () => {
	const cases: Array< [ string, string, 'true' | 'false' ] > = [
		[ 'site-7/postType/post-42', 'postType/post', 'false' ],
		[ 'site-7/postType/wp_block-collection', 'postType/other', 'true' ],
		[ 'site-12/postType/my-type-42', 'postType/other', 'false' ],
		[ 'site-7/taxonomy/category-collection', 'taxonomy/category', 'true' ],
		[ 'site-7/taxonomy/post_tag-3', 'taxonomy/post_tag', 'false' ],
		[ 'site-7/taxonomy/genre-3', 'taxonomy/other', 'false' ],
		[ 'site-7/root/comment-collection', 'root/comment', 'true' ],
		[ 'site-7/root/site-1', 'root/other', 'false' ],
		// A logged-in user chooses the entity kind and name of a signed room.
		[ 'site-7/x/random-1', 'other', 'false' ],
		[ 'site-7/x/random-collection', 'other', 'false' ],
		[ 'site-7/postType/constructor-1', 'postType/other', 'false' ],
		[ 'site-7/constructor/post-1', 'other', 'false' ],
		[ 'site-7/post-1', 'other', 'false' ],
	];
	for ( const [ room, roomKind, isCollection ] of cases ) {
		assert.deepStrictEqual(
			getRoomLabels( room ),
			{ room_kind: roomKind, is_collection: isCollection },
			room
		);
	}
} );
