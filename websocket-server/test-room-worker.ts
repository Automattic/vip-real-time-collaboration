// A room worker for tests. It behaves as `room-worker.ts` does, but it fails
// on a room whose name contains `crash`, and it never returns on a room whose
// name contains `stall`.
import { parentPort } from 'node:worker_threads';

import './room-worker';

import type { RoomWorkerRequest } from './room-worker';

parentPort?.on( 'message', ( request: RoomWorkerRequest ) => {
	if ( request.op !== 'open' ) {
		return;
	}
	if ( request.room.includes( 'crash' ) ) {
		throw new Error( 'Test worker failure' );
	}
	if ( request.room.includes( 'stall' ) ) {
		for (;;) {
			// Block the event loop of this thread.
		}
	}
} );
