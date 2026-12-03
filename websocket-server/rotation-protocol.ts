/**
 * Messages that move every client of a post room to a rebuilt document
 * ("document rotation"). They travel inside the room's y-websocket payloads,
 * next to the sync and awareness messages, with their own message type:
 *
 *     [varuint ROTATION_MESSAGE_TYPE][varuint kind][...fields]
 *
 * Client to server:
 * - hello:   [varuint capabilities][varuint generation + 1, or 0 for an empty document]
 *            Sent before the first other message of a connection, and again
 *            whenever the client's document generation changes.
 * - held:    [varuint rotationId] The client holds its local edits.
 * - rebuilt: [varuint rotationId][varUint8Array update] The leader's rebuilt document (Yjs V2 update).
 * - abort:   [varuint rotationId] The client cannot take part.
 *
 * Server to client:
 * - hold:    [varuint rotationId]
 * - rebuild: [varuint rotationId] Sent to the leader only.
 * - replace: [varuint rotationId, 0 for a stale client][varuint generation][varUint8Array update]
 * - release: [varuint rotationId] The rotation ended without a new document.
 *
 * This module is shared by the server and the editor client, like
 * `protocol.ts`. Decoding is strict and throws `RotationProtocolError`.
 */

import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

/** y-protocols uses 0 to 3. Clients that do not know this type log and ignore it. */
export const ROTATION_MESSAGE_TYPE = 20;

/** The client can hold, rebuild and replace its document. */
export const CAPABILITY_ROTATION = 1;

/** Largest rebuilt document that a client or server accepts. */
export const MAX_ROTATION_UPDATE_BYTES = 32 * 1024 * 1024;
const MAX_VARUINT = 0xffffffff;

export type ClientRotationMessage =
	| { kind: 'hello'; capabilities: number; generation: number | null }
	| { kind: 'held'; rotationId: number }
	| { kind: 'rebuilt'; rotationId: number; update: Uint8Array }
	| { kind: 'abort'; rotationId: number };

export type ServerRotationMessage =
	| { kind: 'hold'; rotationId: number }
	| { kind: 'rebuild'; rotationId: number }
	| { kind: 'replace'; rotationId: number; generation: number; update: Uint8Array }
	| { kind: 'release'; rotationId: number };

const CLIENT_KINDS = { hello: 0, held: 1, rebuilt: 2, abort: 3 } as const;
const SERVER_KINDS = { hold: 10, rebuild: 11, replace: 12, release: 13 } as const;

export class RotationProtocolError extends Error {
	public constructor( message: string ) {
		super( message );
		this.name = 'RotationProtocolError';
	}
}

/** Whether a y-websocket payload is a rotation message. */
export function isRotationPayload( payload: Uint8Array ): boolean {
	// The type is a varuint below 128, so it is one byte.
	return payload.length > 0 && payload[ 0 ] === ROTATION_MESSAGE_TYPE;
}

function readCheckedVarUint( decoder: decoding.Decoder ): number {
	if ( ! decoding.hasContent( decoder ) ) {
		throw new RotationProtocolError( 'Truncated rotation message' );
	}
	let value: number;
	try {
		value = decoding.readVarUint( decoder );
	} catch {
		throw new RotationProtocolError( 'Malformed varuint' );
	}
	if ( ! Number.isSafeInteger( value ) || value < 0 || value > MAX_VARUINT ) {
		throw new RotationProtocolError( 'Varuint out of range' );
	}
	return value;
}

function readUpdate( decoder: decoding.Decoder ): Uint8Array {
	const length = readCheckedVarUint( decoder );
	if ( length === 0 || length > MAX_ROTATION_UPDATE_BYTES ) {
		throw new RotationProtocolError( 'Rotation update has an invalid size' );
	}
	if ( decoder.arr.length - decoder.pos < length ) {
		throw new RotationProtocolError( 'Truncated rotation update' );
	}
	return decoding.readUint8Array( decoder, length );
}

function readRotationId( decoder: decoding.Decoder ): number {
	const rotationId = readCheckedVarUint( decoder );
	if ( rotationId === 0 ) {
		throw new RotationProtocolError( 'Rotation ID must not be 0' );
	}
	return rotationId;
}

function startDecoding( payload: Uint8Array ): { decoder: decoding.Decoder; kind: number } {
	const decoder = decoding.createDecoder( payload );
	if ( readCheckedVarUint( decoder ) !== ROTATION_MESSAGE_TYPE ) {
		throw new RotationProtocolError( 'Not a rotation message' );
	}
	return { decoder, kind: readCheckedVarUint( decoder ) };
}

function finishDecoding( decoder: decoding.Decoder ): void {
	if ( decoding.hasContent( decoder ) ) {
		throw new RotationProtocolError( 'Trailing bytes in rotation message' );
	}
}

/** Decode a message from a client. The payload must start with the rotation message type. */
export function decodeClientRotationMessage( payload: Uint8Array ): ClientRotationMessage {
	const { decoder, kind } = startDecoding( payload );
	let message: ClientRotationMessage;
	switch ( kind ) {
		case CLIENT_KINDS.hello: {
			const capabilities = readCheckedVarUint( decoder );
			// One capability exists. Any other value is unknown.
			if ( capabilities !== 0 && capabilities !== CAPABILITY_ROTATION ) {
				throw new RotationProtocolError( 'Unknown capability' );
			}
			const generationPlusOne = readCheckedVarUint( decoder );
			message = {
				kind: 'hello',
				capabilities,
				generation: generationPlusOne === 0 ? null : generationPlusOne - 1,
			};
			break;
		}
		case CLIENT_KINDS.held:
			message = { kind: 'held', rotationId: readRotationId( decoder ) };
			break;
		case CLIENT_KINDS.rebuilt:
			message = {
				kind: 'rebuilt',
				rotationId: readRotationId( decoder ),
				update: readUpdate( decoder ),
			};
			break;
		case CLIENT_KINDS.abort:
			message = { kind: 'abort', rotationId: readRotationId( decoder ) };
			break;
		default:
			throw new RotationProtocolError( 'Unknown client rotation message' );
	}
	finishDecoding( decoder );
	return message;
}

/** Decode the rest of a server message, after y-websocket read the message type. */
export function readServerRotationMessage( decoder: decoding.Decoder ): ServerRotationMessage {
	const kind = readCheckedVarUint( decoder );
	let message: ServerRotationMessage;
	switch ( kind ) {
		case SERVER_KINDS.hold:
			message = { kind: 'hold', rotationId: readRotationId( decoder ) };
			break;
		case SERVER_KINDS.rebuild:
			message = { kind: 'rebuild', rotationId: readRotationId( decoder ) };
			break;
		case SERVER_KINDS.replace:
			message = {
				kind: 'replace',
				rotationId: readCheckedVarUint( decoder ),
				generation: readCheckedVarUint( decoder ),
				update: readUpdate( decoder ),
			};
			break;
		case SERVER_KINDS.release:
			message = { kind: 'release', rotationId: readRotationId( decoder ) };
			break;
		default:
			throw new RotationProtocolError( 'Unknown server rotation message' );
	}
	finishDecoding( decoder );
	return message;
}

/** Decode a whole server message. */
export function decodeServerRotationMessage( payload: Uint8Array ): ServerRotationMessage {
	const decoder = decoding.createDecoder( payload );
	if ( readCheckedVarUint( decoder ) !== ROTATION_MESSAGE_TYPE ) {
		throw new RotationProtocolError( 'Not a rotation message' );
	}
	return readServerRotationMessage( decoder );
}

function writeHeader( kind: number ): encoding.Encoder {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, ROTATION_MESSAGE_TYPE );
	encoding.writeVarUint( encoder, kind );
	return encoder;
}

export function encodeClientRotationMessage( message: ClientRotationMessage ): Uint8Array {
	const encoder = writeHeader( CLIENT_KINDS[ message.kind ] );
	switch ( message.kind ) {
		case 'hello':
			encoding.writeVarUint( encoder, message.capabilities );
			encoding.writeVarUint( encoder, message.generation === null ? 0 : message.generation + 1 );
			break;
		case 'rebuilt':
			encoding.writeVarUint( encoder, message.rotationId );
			encoding.writeVarUint8Array( encoder, message.update );
			break;
		case 'held':
		case 'abort':
			encoding.writeVarUint( encoder, message.rotationId );
			break;
	}
	return encoding.toUint8Array( encoder );
}

export function encodeServerRotationMessage( message: ServerRotationMessage ): Uint8Array {
	const encoder = writeHeader( SERVER_KINDS[ message.kind ] );
	encoding.writeVarUint( encoder, message.rotationId );
	if ( message.kind === 'replace' ) {
		encoding.writeVarUint( encoder, message.generation );
		encoding.writeVarUint8Array( encoder, message.update );
	}
	return encoding.toUint8Array( encoder );
}
