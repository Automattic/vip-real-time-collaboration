/**
 * Messages that move every client of a post room to a rebuilt document
 * ("document rotation"). They travel inside the room's y-websocket payloads,
 * next to the sync and awareness messages, with their own message type:
 *
 *     [varuint ROTATION_MESSAGE_TYPE][varuint kind][...fields]
 *
 * Client to server:
 * - hello:   [varuint flags][varuint generation + 1, or 0 for an empty document]
 *            [varuint generationId, or 0 for a document never rotated]
 *            [varuint roomInstance, or 0] Sent before the first other message
 *            of a connection, and again whenever the client's document
 *            generation or flags change. The server gives each rotated
 *            document a random generation ID: two documents are the same
 *            document only when generation and ID match, as a room that lost
 *            its state can rotate the same document again. `roomInstance` is
 *            the one that the client last got in `welcome` for this room.
 *            Flags: `CAPABILITY_ROTATION`, and, only with it,
 *            `HELLO_UNSYNCED_EDITS` and `HELLO_EDITED`.
 * - held:    [varuint rotationId] The client holds its local edits. 0 answers the
 *            hold of a stale client, and the server ignores it.
 * - rebuilt: [varuint rotationId][varUint8Array update] The leader's rebuilt document (Yjs V2 update).
 * - abort:   [varuint rotationId] The client cannot take part. The server ignores 0.
 *
 * Server to client:
 * - welcome: [varuint roomInstance] Sent when a connection joins the room's
 *            document. The room has a new random instance after it lost its
 *            state.
 * - hold:    [varuint rotationId, 0 for a stale client] A stale client holds
 *            until `replace` with rotation ID 0, or until its connection closes.
 * - rebuild: [varuint rotationId] Sent to the leader only.
 * - replace: [varuint rotationId, 0 for a stale client][varuint generation][varUint8Array update]
 *            [varUint8Array missed] `missed` has the updates of the previous
 *            document that the client did not get while it held (a Yjs V1
 *            update, empty when there are none).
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

/**
 * The client made edits while it was not synced with the server, which the
 * server may not have. A server that cannot merge them into its current
 * document must not replace the client's document.
 */
export const HELLO_UNSYNCED_EDITS = 2;

/**
 * The client changed its current document, so a server that did not have
 * that document since then may not have those edits.
 */
export const HELLO_EDITED = 4;

/**
 * Room close code for a client that cannot follow the room to its current
 * document, for example a client without rotation in a rotated room, or a
 * client whose offline edits the room cannot merge. Clients do not subscribe
 * again after it: clients that know it ask the user to reload, and older
 * clients show their connection error. Both keep the editor's content.
 */
export const ROOM_DOCUMENT_REPLACED_CLOSE_CODE = 4007;

/** Largest rebuilt document that a client or server accepts. */
export const MAX_ROTATION_UPDATE_BYTES = 32 * 1024 * 1024;
const MAX_VARUINT = 0xffffffff;

export type ClientRotationMessage =
	| {
			kind: 'hello';
			capabilities: number;
			unsyncedEdits: boolean;
			generation: number | null;
			/** The ID that the server gave the rotated document, or 0. */
			generationId: number;
			edited: boolean;
			roomInstance: number;
	  }
	| { kind: 'held'; rotationId: number }
	| { kind: 'rebuilt'; rotationId: number; update: Uint8Array }
	| { kind: 'abort'; rotationId: number };

export type ServerRotationMessage =
	| { kind: 'welcome'; roomInstance: number }
	| { kind: 'hold'; rotationId: number }
	| { kind: 'rebuild'; rotationId: number }
	| {
			kind: 'replace';
			rotationId: number;
			generation: number;
			update: Uint8Array;
			missed: Uint8Array | null;
	  }
	| { kind: 'release'; rotationId: number };

const CLIENT_KINDS = { hello: 0, held: 1, rebuilt: 2, abort: 3 } as const;
const SERVER_KINDS = { hold: 10, rebuild: 11, replace: 12, release: 13, welcome: 14 } as const;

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

/** An update that may be empty, which means none. */
function readOptionalUpdate( decoder: decoding.Decoder ): Uint8Array | null {
	if ( decoder.arr[ decoder.pos ] === 0 ) {
		decoding.readVarUint( decoder );
		return null;
	}
	return readUpdate( decoder );
}

function readRotationId( decoder: decoding.Decoder ): number {
	const rotationId = readCheckedVarUint( decoder );
	if ( rotationId === 0 ) {
		throw new RotationProtocolError( 'Rotation ID must not be 0' );
	}
	return rotationId;
}

/** Whether a set of flags has this one, a power of two. */
function hasFlag( flags: number, flag: number ): boolean {
	return Math.floor( flags / flag ) % 2 === 1;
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
			const flags = readCheckedVarUint( decoder );
			// Edits matter only to a client that can rotate. Any other value is unknown.
			if (
				( flags !== 0 && ! hasFlag( flags, CAPABILITY_ROTATION ) ) ||
				flags > CAPABILITY_ROTATION + HELLO_UNSYNCED_EDITS + HELLO_EDITED
			) {
				throw new RotationProtocolError( 'Unknown capability' );
			}
			const generationPlusOne = readCheckedVarUint( decoder );
			message = {
				kind: 'hello',
				capabilities: flags === 0 ? 0 : CAPABILITY_ROTATION,
				unsyncedEdits: hasFlag( flags, HELLO_UNSYNCED_EDITS ),
				generation: generationPlusOne === 0 ? null : generationPlusOne - 1,
				generationId: readCheckedVarUint( decoder ),
				edited: hasFlag( flags, HELLO_EDITED ),
				roomInstance: readCheckedVarUint( decoder ),
			};
			break;
		}
		case CLIENT_KINDS.held:
			message = { kind: 'held', rotationId: readCheckedVarUint( decoder ) };
			break;
		case CLIENT_KINDS.rebuilt:
			message = {
				kind: 'rebuilt',
				rotationId: readRotationId( decoder ),
				update: readUpdate( decoder ),
			};
			break;
		case CLIENT_KINDS.abort:
			message = { kind: 'abort', rotationId: readCheckedVarUint( decoder ) };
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
		case SERVER_KINDS.welcome:
			message = { kind: 'welcome', roomInstance: readCheckedVarUint( decoder ) };
			break;
		case SERVER_KINDS.hold:
			message = { kind: 'hold', rotationId: readCheckedVarUint( decoder ) };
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
				missed: readOptionalUpdate( decoder ),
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
			encoding.writeVarUint(
				encoder,
				message.capabilities +
					( message.unsyncedEdits ? HELLO_UNSYNCED_EDITS : 0 ) +
					( message.edited ? HELLO_EDITED : 0 )
			);
			encoding.writeVarUint( encoder, message.generation === null ? 0 : message.generation + 1 );
			encoding.writeVarUint( encoder, message.generationId );
			encoding.writeVarUint( encoder, message.roomInstance );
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
	if ( message.kind === 'welcome' ) {
		encoding.writeVarUint( encoder, message.roomInstance );
		return encoding.toUint8Array( encoder );
	}
	encoding.writeVarUint( encoder, message.rotationId );
	if ( message.kind === 'replace' ) {
		encoding.writeVarUint( encoder, message.generation );
		encoding.writeVarUint8Array( encoder, message.update );
		encoding.writeVarUint8Array( encoder, message.missed ?? new Uint8Array() );
	}
	return encoding.toUint8Array( encoder );
}
