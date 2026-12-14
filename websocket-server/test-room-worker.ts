// A room worker for tests. It behaves as `room-worker.ts` does, with these
// faults, chosen by a word in the room name:
// - `crash`: fails when a connection opens.
// - `stall`: never returns when a connection opens.
// - `oom`: fills the heap when a connection opens.
// - `slow`: takes 200 ms for each payload.
import { parentPort } from 'node:worker_threads';

import type { RoomWorkerRequest } from './room-worker';

const SLOW_REQUEST_MS = 200;
const slowConnections = new Set< number >();

// Registered before `room-worker.ts` loads, so that a fault comes before the reply.
parentPort?.on( 'message', ( request: RoomWorkerRequest ) => {
	if ( request.op === 'receive' && slowConnections.has( request.id ) ) {
		const end = performance.now() + SLOW_REQUEST_MS;
		while ( performance.now() < end ) {
			// Block the event loop of this thread.
		}
	}
	if ( request.op !== 'open' ) {
		return;
	}
	if ( request.room.includes( 'slow' ) ) {
		slowConnections.add( request.id );
	}
	if ( request.room.includes( 'crash' ) ) {
		throw new Error( 'Test worker failure' );
	}
	if ( request.room.includes( 'stall' ) ) {
		for (;;) {
			// Block the event loop of this thread.
		}
	}
	if ( request.room.includes( 'oom' ) ) {
		const hog: number[][] = [];
		for (;;) {
			hog.push( new Array< number >( 100_000 ).fill( hog.length ) );
		}
	}
} );

// A static import would load before the listener above is registered.
// eslint-disable-next-line @typescript-eslint/no-require-imports
require( './room-worker' );
