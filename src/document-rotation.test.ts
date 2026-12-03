import * as decoding from 'lib0/decoding';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import * as Yjs from 'yjs';

import { createRoomRotation, type DocumentRotation } from './document-rotation';
import {
	CAPABILITY_ROTATION,
	decodeClientRotationMessage,
	encodeServerRotationMessage,
	ROTATION_MESSAGE_TYPE,
} from '../websocket-server/rotation-protocol';

import type { WebsocketProvider } from 'y-websocket';

/** A socket class that records what it sends. */
class RecordingSocket {
	public static sent: Uint8Array[] = [];

	public send( data: Uint8Array ): void {
		RecordingSocket.sent.push( data );
	}
}

function createProvider() {
	const calls: string[] = [];
	const provider = {
		messageHandlers: [] as unknown[],
		ws: { send: ( data: Uint8Array ) => RecordingSocket.sent.push( data ) },
		on: () => undefined,
		off: () => undefined,
		disconnect: () => calls.push( 'disconnect' ),
		connect: () => calls.push( 'connect' ),
	};
	return { provider, calls };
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

describe( 'document rotation client', () => {
	it( 'releases held edits and stops rotating when a replacement fails', async () => {
		RecordingSocket.sent = [];
		const doc = new Yjs.Doc();
		doc.getMap( 'state' ).set( 'generation', 0 );
		const hooks: string[] = [];
		const documentRotation: DocumentRotation = {
			hold: () => hooks.push( 'hold' ),
			release: () => hooks.push( 'release' ),
			rebuild: () => new Uint8Array( [ 1 ] ),
			replace: () => Promise.reject( new Error( 'Unusable document' ) ),
		};
		const rotation = createRoomRotation( doc, documentRotation, undefined );
		const Socket = rotation.wrapWebSocketClass( RecordingSocket as unknown as typeof WebSocket );
		const socket = new ( Socket as unknown as new () => RecordingSocket )();
		const { provider, calls } = createProvider();
		rotation.attach( provider as unknown as WebsocketProvider );

		socket.send( new Uint8Array( [ 0 ] ) );
		const hello = ( data: Uint8Array ) =>
			data[ 0 ] === ROTATION_MESSAGE_TYPE ? decodeClientRotationMessage( data ) : null;
		assert.deepStrictEqual( hello( RecordingSocket.sent[ 0 ] as Uint8Array ), {
			kind: 'hello',
			capabilities: CAPABILITY_ROTATION,
			generation: 0,
		} );

		deliver( provider, encodeServerRotationMessage( { kind: 'hold', rotationId: 7 } ) );
		deliver(
			provider,
			encodeServerRotationMessage( {
				kind: 'replace',
				rotationId: 7,
				generation: 1,
				update: new Uint8Array( [ 1 ] ),
			} )
		);
		await new Promise( resolve => setTimeout( resolve, 0 ) );

		assert.deepStrictEqual( hooks, [ 'hold', 'release' ] );
		assert.deepStrictEqual( calls, [ 'disconnect', 'connect' ] );

		// The next message tells the server that this client cannot rotate.
		RecordingSocket.sent = [];
		socket.send( new Uint8Array( [ 0 ] ) );
		assert.deepStrictEqual( hello( RecordingSocket.sent[ 0 ] as Uint8Array ), {
			kind: 'hello',
			capabilities: 0,
			generation: 0,
		} );
	} );
} );
