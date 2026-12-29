/**
 * External dependencies
 */
import { addAction } from '@wordpress/hooks';
import { WebsocketProvider, type WebsocketProviderOptions } from 'y-websocket';

import { setupBackgroundAwarenessRenewal } from '@/background-awareness';
import {
	BACKGROUND_RETRIES_FAILED_THRESHOLD,
	createConnect,
	getBackoffDelayInMs,
	MAX_RECONNECT_JITTER,
} from '@/reconnect';
import { setupRoomClientLimit } from '@/room-limit';
import { setupRoomPresence } from '@/room-presence';
import { createSharedWebSocketAdapter } from '@/shared-websocket';
import { isDevelopment, BLOG_ID } from '@/utilities/config';
import { WebSocketError } from '@/utilities/error';
import { Logger } from '@/utilities/logger';
import { SyncConnectionStatusEmitter } from '@/utilities/sync-event-emitter';
import { getWebSocketClosePolicy, getWebSocketCloseScope } from '@/websocket-close-policy';
import { encodeStateAsUpdate, isYjsModuleSet, setYjsModule } from '@/yjs-shim';

import type {
	ConnectionError,
	ConnectionStatus,
	ProviderCreator,
	ProviderCreatorOptions,
	ProviderCreatorResult,
	ProviderEventMap,
} from '@/types/sync';

interface WebSocketConnectionDependencies {
	PhysicalWebSocket?: typeof WebSocket;
	fetchToken?: ( syncObjectType: string, syncObjectId: string ) => Promise< string >;
	waitBeforeRetry?: ( delayInMs: number | null, signal?: AbortSignal ) => Promise< void >;
}

const defaultResult: ProviderCreatorResult = {
	destroy: () => {},
	on: () => {},
};

const logger = new Logger( 'websocket-client' );

/**
 * A room close resets backoff attempts only when the room stayed synced at
 * least this long, so a room closed right after each sync keeps backing off.
 * The close handler compares wall-clock times, because background tabs
 * throttle timers.
 */
const MIN_STABLE_SYNC_MS = 2000;

/**
 * Ends the retry wait of every open room. A login in WordPress's popup does not
 * leave the tab, but Heartbeat fires this action after it.
 */
const endRetryWaits = new Set< () => void >();
addAction( 'heartbeat.nonces-expired', 'vip-rtc/retry-after-login', () => {
	endRetryWaits.forEach( endRetryWait => endRetryWait() );
} );

/**
 * Function that creates a new WebSocket Connection.
 *
 * @param {string} serverUrl The WebSocket server URL.
 * @param {WebSocketConnectionDependencies} dependencies Optional test overrides.
 * @return {ProviderCreator} A function that connects a Y.Doc to a WebSocket server.
 */
export function createWebSocketConnection(
	serverUrl: string,
	dependencies: WebSocketConnectionDependencies = {}
): ProviderCreator {
	// One jitter for every room on this page. See `MAX_RECONNECT_JITTER`.
	const reconnectJitter = Math.random() * MAX_RECONNECT_JITTER;
	const providerOptions: WebsocketProviderOptions = {
		/**
		 * Disable automatic connection to prevent websocket from attempting to connect
		 * before the auth token is fetched.
		 */
		connect: false,
		// Every room on this page shares one physical WebSocket.
		WebSocketPolyfill: createSharedWebSocketAdapter( serverUrl, dependencies.PhysicalWebSocket ),
	};

	return async function ( {
		awareness,
		objectType,
		objectId,
		ydoc,
		Y,
	}: ProviderCreatorOptions ): Promise< ProviderCreatorResult > {
		try {
			if ( Y ) {
				// Point the bundled y-websocket and y-protocols modules at the
				// Yjs instance used by the editor. See yjs-shim.ts.
				setYjsModule( Y );
			} else if ( ! isYjsModuleSet() ) {
				// Without a Yjs module, the bundled y-websocket and y-protocols
				// modules would fail later with an obscure TypeError when the
				// first sync message is written. Fail fast with a clear message.
				logger.error(
					'WebSocket sync disabled: no Yjs module available. Expected the `Y` provider option or the `wp.sync.Y` global (older Gutenberg).'
				);

				return defaultResult;
			}

			// For now, we only support collections and traditional post types.
			const isUnsupportedObjectType =
				null !== objectId &&
				( ! objectType.startsWith( 'postType/' ) || ! parseInt( objectId, 10 ) );

			if ( isUnsupportedObjectType ) {
				logger.debug( 'WebSocket connection skipped for unsupported object', {
					objectType,
					objectId,
				} );
				return defaultResult;
			}

			/**
			 * Some entities like posts aren't unique across all sites in a multisite setup.
			 * To avoid conflicts, we add the blog ID to the room name.
			 *
			 * This might not be desired for entities like sites which are unique across the
			 * multisite. We don't sync entities like those yet. When we do, we'll need to revisit
			 * adding the blog ID to the room name as that won't be needed.
			 */
			const roomName = `site-${ BLOG_ID ?? 1 }/${ objectType }-${ objectId ?? 'collection' }`;
			const options = {
				...providerOptions,
				awareness,
			};
			const provider = new WebsocketProvider( serverUrl, roomName, ydoc, options );
			const retryState = { attempts: 0, eligible: true };

			// Set when this connection voluntarily yields its slot because the room
			// is over its configured connection limit (see `setupRoomClientLimit`).
			// This yield is terminal: the close handler surfaces the limit modal and
			// does NOT reconnect. Reconnecting would re-occupy the slot, re-trigger
			// the eviction, and thrash the server (manifesting as a follow-on 4002
			// connection-limit rejection).
			let roomLimitExceeded = false;

			// Create a typed event emitter for our custom sync-connection-status event.
			const syncStatusEmitter = new SyncConnectionStatusEmitter();
			// True while an error status is showing. Only `handleSync` clears it.
			let hasConnectionError = false;
			const getRetryStatusFields = () => ( {
				willAutoRetryInMs: getBackoffDelayInMs( retryState.attempts, reconnectJitter ),
				backgroundRetriesFailed: retryState.attempts >= BACKGROUND_RETRIES_FAILED_THRESHOLD,
			} );
			const handleTokenFetchFailure = (
				errorCode: ConnectionError[ 'code' ],
				willRetry: boolean
			): void => {
				hasConnectionError = true;
				syncStatusEmitter.emit( {
					status: 'disconnected',
					error: new WebSocketError( errorCode ),
					...( willRetry ? getRetryStatusFields() : {} ),
				} );
			};

			const cleanupRoomClientLimit = setupRoomClientLimit( provider, roomName, exceeded => {
				roomLimitExceeded = exceeded;
			} );

			const cleanupRoomPresence = setupRoomPresence( provider, objectType, objectId );
			const cleanupBackgroundAwareness =
				objectId !== null ? setupBackgroundAwarenessRenewal( provider ) : () => {};

			let syncedAt: number | null = null;

			const handleConnectionClose = ( event: CloseEvent | null ): void => {
				const closeCode = event?.code;
				const closeScope = getWebSocketCloseScope( event );
				const closePolicy = getWebSocketClosePolicy( closeScope, closeCode, roomLimitExceeded );
				hasConnectionError = true;
				if ( syncedAt !== null && Date.now() - syncedAt >= MIN_STABLE_SYNC_MS ) {
					retryState.attempts = 1;
				}
				syncedAt = null;
				const shouldRetry = closePolicy.shouldRetry;
				if ( closeScope === 'room' ) {
					const details = {
						room: roomName,
						closeCode,
						willRetry: shouldRetry,
					};
					if ( shouldRetry ) {
						logger.warn( 'WebSocket room connection closed', details );
					} else {
						logger.error( 'WebSocket room connection closed', details );
					}
				}
				if ( ! shouldRetry ) {
					retryState.eligible = false;
				}

				// Retry-state fields drive Gutenberg's default modal (countdown
				// and threshold-based reveal). Omit them for errors handled by
				// our custom modal so the `editor.isSyncConnectionErrorHandled`
				// filter keeps Gutenberg's modal fully suppressed; emitting
				// `willAutoRetryInMs` would make `canRetry` truthy and bypass
				// the takeover check. `canManuallyRetry` is never set: the
				// default modal's Retry button calls `retrySyncConnection()`
				// which only reaches the built-in HTTP polling provider.
				const retryStateFields = closePolicy.includeRetryMetadata ? getRetryStatusFields() : {};

				syncStatusEmitter.emit( {
					status: 'disconnected',
					error: new WebSocketError( closePolicy.errorCode ),
					...retryStateFields,
				} );

				// A room-limit yield is terminal — do not reconnect (see above).
				if ( shouldRetry ) {
					void connectController.connect().catch( () => {} );
				}
			};

			provider.on( 'connection-close', handleConnectionClose );

			// Listen to y-websocket's status event for connecting/connected states
			const handleStatus = ( event: ConnectionStatus ): void => {
				/*
				 * Skip 'disconnected' status - handled in connection-close above to preserve error details.
				 * y-websocket emits 'connection-close' (with error code) then 'status: disconnected' (no error).
				 *
				 * While an error is showing, also skip 'connecting' and 'connected'. The server
				 * accepts the socket before rejecting with 4002/4003 (see PR #121), so 'connected'
				 * can be followed by a rejection. Only 'sync' proves acceptance; see handleSync.
				 */
				if ( event.status !== 'disconnected' && ! hasConnectionError ) {
					syncStatusEmitter.emit( { status: event.status } );
				}
			};
			provider.on( 'status', handleStatus );

			// 'sync' is the first event that proves the server accepted this client
			// into the room. Record the sync time for the backoff reset, clear any
			// retained error, and emit a single 'connected'.
			const handleSync = ( synced: boolean ): void => {
				if ( ! synced ) {
					return;
				}
				syncedAt = Date.now();
				if ( hasConnectionError ) {
					hasConnectionError = false;
					syncStatusEmitter.emit( { status: 'connected' } );
				}
			};
			provider.on( 'sync', handleSync );

			// When returning to the tab, wake a stalled or stopped retry wait.
			const handleVisibilityChange = (): void => {
				if ( document.visibilityState === 'visible' ) {
					connectController.wakeRetry();
				}
			};
			if ( typeof document !== 'undefined' ) {
				document.addEventListener( 'visibilitychange', handleVisibilityChange );
			}

			let disposed = false;
			let unregisterDebugDocument: ( () => void ) | undefined;
			const disposeProvider = (): void => {
				if ( disposed ) {
					return;
				}
				disposed = true;
				retryState.eligible = false;
				connectController.cancelRetry();
				endRetryWaits.delete( connectController.cancelRetry );
				if ( typeof document !== 'undefined' ) {
					document.removeEventListener( 'visibilitychange', handleVisibilityChange );
				}
				cleanupRoomClientLimit();
				cleanupRoomPresence();
				cleanupBackgroundAwareness();
				unregisterDebugDocument?.();
				provider.off( 'connection-close', handleConnectionClose );
				provider.off( 'status', handleStatus );
				provider.off( 'sync', handleSync );
				syncStatusEmitter.destroy();
				provider.destroy();
			};

			// The handlers above read `connectController` only after this line runs.
			const connectController = createConnect( {
				provider,
				syncObjectType: objectType,
				syncObjectId: objectId ?? 'collection',
				retryState,
				reconnectJitter,
				fetchToken: dependencies.fetchToken,
				waitBeforeRetry: dependencies.waitBeforeRetry,
				onTokenFetchFailure: handleTokenFetchFailure,
				onFatalConnectError: error => {
					logger.critical( 'Fatal WebSocket connection failure', { error } );
					disposeProvider();
				},
			} );
			endRetryWaits.add( connectController.cancelRetry );

			// Provide some debugging functions in development mode.
			if ( isDevelopment() ) {
				const documents = ( window.VIP_RTC.debug.documents ??= new Map() );
				const debugDocument = {
					toJSON: () =>
						Object.fromEntries(
							Array.from( ydoc.share, ( [ name, type ] ) => [ name, type.toJSON() ] )
						),
					toUpdate: () => encodeStateAsUpdate( ydoc ),
				};
				documents.set( roomName, debugDocument );
				unregisterDebugDocument = () => {
					if ( documents.get( roomName ) === debugDocument ) {
						documents.delete( roomName );
					}
				};

				// Because there are multiple providers, disconnectWebSocket() and
				// reconnectWebSocket() will be overridden by the last entity or collection
				// provider created. Call the previous function if present.

				const previousDisconnectFunction = window.VIP_RTC.debug.disconnectWebSocket;
				window.VIP_RTC.debug.disconnectWebSocket = () => {
					if ( previousDisconnectFunction ) {
						previousDisconnectFunction();
					}

					provider.disconnect();
				};

				const previousReconnectFunction = window.VIP_RTC.debug.reconnectWebSocket;
				window.VIP_RTC.debug.reconnectWebSocket = () => {
					if ( previousReconnectFunction ) {
						previousReconnectFunction();
					}

					// connect() ignores calls during a backoff wait, so end the wait
					// to let the pending attempt connect now.
					connectController.cancelRetry();
					void connectController.connect().catch( () => {} );
				};
			}

			await connectController.connect();

			return {
				destroy: disposeProvider,
				on: < K extends keyof ProviderEventMap >(
					event: K,
					callback: ( data: ProviderEventMap[ K ] ) => void
				) => {
					if ( 'status' === event ) {
						syncStatusEmitter.on( callback );
					}
				},
			};
		} catch ( err ) {
			logger.critical( 'Failed to create WebSocket connection', { error: err } );
		}

		return defaultResult;
	};
}
