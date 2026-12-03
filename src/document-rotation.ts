/**
 * Client side of document rotation. See `websocket-server/post-room.ts` for
 * the handshake and `websocket-server/rotation-protocol.ts` for the messages.
 *
 * Gutenberg offers `documentRotation` hooks to a provider when it can hold,
 * rebuild and replace an entity's document. This module answers the server's
 * rotation messages with those hooks, and tells the server, before any other
 * message of a connection, whether this client can rotate, which document
 * it has (its generation and generation ID), whether it edited that
 * document, and whether it made edits that the server may not have. The
 * server says which room instance the connection reached (`welcome`); the
 * next hello repeats it, so that the server can tell whether this tab synced
 * its edits with a room that has since restarted.
 *
 * When Gutenberg cannot load a replacement, the tab keeps its document and
 * edits, and connects again as a stale client: the server takes its edits and
 * sends the current document again. After `MAX_REPLACE_ATTEMPTS` failures the
 * room stops, and the editor asks the user to reload, with the content still
 * in the editor.
 */

import * as decoding from 'lib0/decoding';

import {
	CAPABILITY_ROTATION,
	MAX_ROTATION_UPDATE_BYTES,
	ROTATION_MESSAGE_TYPE,
	encodeClientRotationMessage,
	readServerRotationMessage,
	type ClientRotationMessage,
	type ServerRotationMessage,
} from '../websocket-server/rotation-protocol';
import { Logger } from '@/utilities/logger';

import type { WebsocketProvider } from 'y-websocket';
import type * as Y from 'yjs';

/** The rotation hooks of Gutenberg's sync manager. Older versions do not have them. */
export interface DocumentRotation {
	/** An undo or redo while holding waits with the held edits. */
	hold: () => void;
	release: () => void;
	rebuild: () => Uint8Array;
	/** `missed` has the updates that the document did not get while holding. */
	replace: ( update: Uint8Array, missed?: Uint8Array ) => Promise< void >;
}

const STATE_MAP_KEY = 'state';
const GENERATION_KEY = 'generation';
const GENERATION_ID_KEY = 'generationId';
const MESSAGE_SYNC = 0;
const SYNC_STEP_1 = 0;

/**
 * A client that holds longer than this releases on its own. The server gives
 * up on a rotation sooner, so this only matters when the server is gone.
 */
const CLIENT_HOLD_TIMEOUT_MS = 30_000;

/** Failed replacements in a row before the room stops and the user is asked to reload. */
export const MAX_REPLACE_ATTEMPTS = 3;

/** Origins of document changes that are not edits of this tab. */
const NON_EDIT_ORIGINS = new Set< unknown >( [ null, undefined, 'syncManager' ] );

const logger = new Logger( 'document-rotation' );

type MessageHandler = (
	encoder: unknown,
	decoder: decoding.Decoder,
	provider: WebsocketProvider,
	emitSynced: boolean,
	messageType: number
) => void;

/** The generation of a document, or null when it is still empty. */
function readGeneration( ydoc: Y.Doc ): number | null {
	if ( ydoc.store.clients.size === 0 ) {
		return null;
	}
	const generation = ydoc.getMap( STATE_MAP_KEY ).get( GENERATION_KEY );
	return 'number' === typeof generation && Number.isInteger( generation ) && generation >= 0
		? generation
		: 0;
}

/** The ID that the rebuild gave a document, or 0 for a document never rebuilt. */
function readGenerationId( ydoc: Y.Doc ): number {
	const id = ydoc.getMap( STATE_MAP_KEY ).get( GENERATION_ID_KEY );
	return 'number' === typeof id && Number.isInteger( id ) && id > 0 && id <= 0xffffffff ? id : 0;
}

/** What the provider does for rotation. */
export interface RotationConnection {
	/** Close the room connection, so that the provider connects again after its backoff. */
	reconnect: () => void;
	/** Stop the room connection for good, and ask the user to reload. */
	stop: () => void;
	/** The room started (true) or stopped (false) holding this tab's edits. */
	onHoldChange?: ( holding: boolean ) => void;
}

export interface RoomRotation {
	/** Whether the provider can tell Gutenberg it supports rotation. */
	supported: boolean;
	/** Wrap the provider's WebSocket class so that each connection starts with `hello`. */
	wrapWebSocketClass: ( Base: typeof WebSocket ) => typeof WebSocket;
	/** Handle rotation messages of this provider. Returns a cleanup function. */
	attach: ( provider: WebsocketProvider ) => () => void;
}

export function createRoomRotation(
	ydoc: Y.Doc,
	documentRotation: DocumentRotation | undefined,
	flushLocalUpdates: ( () => void ) | undefined,
	connection?: RotationConnection
): RoomRotation {
	let replaceFailures = 0;
	// Edits of this tab that the server may not have: made while the
	// provider was not synced, or after the server stopped reading this
	// connection with `replace`.
	let unsyncedEdits = false;
	let replaced = false;
	// Whether this tab edited its document, and the room instance that it
	// last reached. See `replaceStaleClient` in `websocket-server/post-room.ts`.
	let edited = false;
	let roomInstance = 0;
	// What each connection last told the server.
	const declared = new WeakMap< object, string >();
	let active: { id: number; timer: ReturnType< typeof setTimeout > } | null = null;
	let currentProvider: WebsocketProvider | null = null;

	function helloFor( socket: object ): Uint8Array | null {
		const capabilities = documentRotation ? CAPABILITY_ROTATION : 0;
		const generation = readGeneration( ydoc );
		const generationId = generation === null ? 0 : readGenerationId( ydoc );
		const unsynced = Boolean( documentRotation ) && unsyncedEdits;
		const key = `${ capabilities }:${ generation }:${ generationId }:${ unsynced }`;
		if ( declared.get( socket ) === key ) {
			return null;
		}
		declared.set( socket, key );
		return encodeClientRotationMessage( {
			kind: 'hello',
			capabilities,
			unsyncedEdits: unsynced,
			generation,
			generationId,
			edited,
			roomInstance,
		} );
	}

	function wrapWebSocketClass( Base: typeof WebSocket ): typeof WebSocket {
		type Sendable = Parameters< WebSocket[ 'send' ] >[ 0 ];
		const Wrapped = class extends ( Base as unknown as new (
			...args: ConstructorParameters< typeof WebSocket >
		) => WebSocket ) {
			public override send( data: Sendable ): void {
				// Once the document is being replaced, Gutenberg carries its
				// changes to the new one, including the updates that the
				// server sent with the replacement.
				if ( replaced && data instanceof Uint8Array && data[ 0 ] === MESSAGE_SYNC ) {
					return;
				}
				// The generation can change between two messages, for example
				// when the persisted document loads. The server must know it
				// before it reads the message.
				const hello = helloFor( this );
				if ( hello ) {
					super.send( hello as Sendable );
				}
				super.send( data );
			}
		};
		return Wrapped as unknown as typeof WebSocket;
	}

	function send( message: ClientRotationMessage ): void {
		try {
			currentProvider?.ws?.send(
				encodeClientRotationMessage( message ) as Parameters< WebSocket[ 'send' ] >[ 0 ]
			);
		} catch ( error: unknown ) {
			logger.warn( 'Could not send a rotation message', { error } );
		}
	}

	function stopHolding(): void {
		if ( active ) {
			clearTimeout( active.timer );
			active = null;
			connection?.onHoldChange?.( false );
		}
	}

	function releaseLocally(): void {
		if ( ! active ) {
			return;
		}
		stopHolding();
		try {
			documentRotation?.release();
		} catch ( error: unknown ) {
			logger.error( 'Could not release held edits', { error } );
		}
	}

	function replaceDocument( message: Extract< ServerRotationMessage, { kind: 'replace' } > ): void {
		if ( ! documentRotation ) {
			return;
		}
		// A rotation ID of 0 replaces a stale document, without a hold.
		if ( message.rotationId !== 0 && active?.id !== message.rotationId ) {
			logger.warn( 'Replacing after the hold ended', { rotationId: message.rotationId } );
		}
		stopHolding();
		replaced = true;
		logger.info( 'Replacing the document', { generation: message.generation } );
		documentRotation.replace( message.update, message.missed ?? undefined ).then(
			() => {
				replaceFailures = 0;
			},
			( error: unknown ) => {
				// Gutenberg keeps the current document when it cannot
				// load the new one, still holding. Apply the held edits,
				// so that the user can keep editing.
				logger.error( 'Could not replace the document; keeping it', { error } );
				try {
					documentRotation.release();
				} catch ( releaseError: unknown ) {
					logger.error( 'Could not release held edits', { error: releaseError } );
				}
				// The server stopped reading this connection, so it may
				// not have these edits.
				unsyncedEdits = true;
				replaceFailures += 1;
				if ( replaceFailures >= MAX_REPLACE_ATTEMPTS ) {
					logger.error( 'Could not replace the document; stopping', {
						attempts: replaceFailures,
					} );
					connection?.stop();
					return;
				}
				// As a stale client, this tab gets the current
				// document again, after the server took its edits.
				replaced = false;
				connection?.reconnect();
			}
		);
	}

	function hold( rotationId: number ): void {
		if ( ! documentRotation ) {
			send( { kind: 'abort', rotationId } );
			return;
		}
		if ( ! active ) {
			try {
				documentRotation.hold();
			} catch ( error: unknown ) {
				logger.warn( 'Could not hold for a rotation', { error } );
				send( { kind: 'abort', rotationId } );
				return;
			}
		} else {
			clearTimeout( active.timer );
		}
		const started = ! active;
		active = {
			id: rotationId,
			timer: setTimeout( () => {
				logger.warn( 'Rotation did not finish; releasing held edits' );
				releaseLocally();
			}, CLIENT_HOLD_TIMEOUT_MS ),
		};
		if ( started ) {
			connection?.onHoldChange?.( true );
		}
		// A stale client holds until the server sends the current document,
		// without answering.
		if ( rotationId !== 0 ) {
			send( { kind: 'held', rotationId } );
		}
	}

	function handle( message: ServerRotationMessage ): void {
		switch ( message.kind ) {
			case 'welcome':
				roomInstance = message.roomInstance;
				return;

			case 'hold':
				hold( message.rotationId );
				return;

			case 'rebuild': {
				if ( ! documentRotation || active?.id !== message.rotationId ) {
					send( { kind: 'abort', rotationId: message.rotationId } );
					return;
				}
				let update: Uint8Array;
				try {
					update = documentRotation.rebuild();
				} catch ( error: unknown ) {
					logger.warn( 'Could not rebuild the document', { error } );
					send( { kind: 'abort', rotationId: message.rotationId } );
					return;
				}
				if ( update.byteLength === 0 || update.byteLength > MAX_ROTATION_UPDATE_BYTES ) {
					send( { kind: 'abort', rotationId: message.rotationId } );
					return;
				}
				send( { kind: 'rebuilt', rotationId: message.rotationId, update } );
				return;
			}

			case 'replace':
				replaceDocument( message );
				return;

			case 'release':
				if ( active?.id === message.rotationId ) {
					releaseLocally();
				}
		}
	}

	function attach( provider: WebsocketProvider ): () => void {
		currentProvider = provider;
		const handlers = provider.messageHandlers as unknown as MessageHandler[];
		const syncHandler = handlers[ MESSAGE_SYNC ];

		// eslint-disable-next-line security/detect-object-injection
		handlers[ ROTATION_MESSAGE_TYPE ] = ( _encoder, decoder ) => {
			let message: ServerRotationMessage;
			try {
				message = readServerRotationMessage( decoder );
			} catch ( error: unknown ) {
				logger.error( 'Malformed rotation message', { error } );
				return;
			}
			handle( message );
		};

		// While holding, Gutenberg applies the held edits before a remote
		// change, so that they apply to the content they came from.
		handlers[ MESSAGE_SYNC ] = ( encoder, decoder, ...rest ) => {
			if ( active && decoder.arr[ decoder.pos ] !== SYNC_STEP_1 ) {
				flushLocalUpdates?.();
			}
			syncHandler?.( encoder, decoder, ...rest );
		};

		// A closed connection cannot finish the rotation. The client keeps its
		// document and connects again.
		const onConnectionClose = (): void => releaseLocally();
		provider.on( 'connection-close', onConnectionClose );

		const onUpdate = ( _update: Uint8Array, origin: unknown ): void => {
			if ( origin === provider || NON_EDIT_ORIGINS.has( origin ) ) {
				return;
			}
			edited = true;
			if ( replaced || ! provider.synced ) {
				unsyncedEdits = true;
			}
		};
		const onSync = ( synced: boolean ): void => {
			if ( synced && ! replaced ) {
				unsyncedEdits = false;
			}
		};
		ydoc.on( 'update', onUpdate );
		provider.on( 'sync', onSync );

		return () => {
			ydoc.off( 'update', onUpdate );
			provider.off( 'sync', onSync );
			provider.off( 'connection-close', onConnectionClose );
			stopHolding();
			currentProvider = null;
		};
	}

	return {
		supported: Boolean( documentRotation ),
		wrapWebSocketClass,
		attach,
	};
}
