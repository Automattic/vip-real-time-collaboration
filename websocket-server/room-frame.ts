import { encodeMessage } from './protocol';

import type { RoomFrame } from './room-backend';

// y-websocket-server broadcasts by passing the same payload object to each
// connection of a room. Keeping the frame of each payload object encodes one
// broadcast one time. The entry goes away with the payload.
const frames = new WeakMap< Uint8Array, { room: string; frame: RoomFrame } >();

export function encodeFrame( room: string, payload: Uint8Array ): RoomFrame {
	const cached = frames.get( payload );
	if ( cached?.room === room ) {
		return cached.frame;
	}
	const frame: RoomFrame = { data: encodeMessage( { type: 'data', room, payload } ) };
	// A y-websocket sync message starts with byte 0, and sync step 2 has type 1.
	// The server sends sync step 2 only in reply to a client's sync step 1.
	if ( payload[ 0 ] === 0 && payload[ 1 ] === 1 ) {
		frame.syncReplyBytes = payload.byteLength;
	}
	frames.set( payload, { room, frame } );
	return frame;
}
