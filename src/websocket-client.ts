/**
 * External dependencies
 */
import { WebsocketProvider, type WebsocketProviderOptions } from 'y-websocket';

import { setupBackgroundAwarenessRenewal } from '@/background-awareness';
import {
	BACKGROUND_RETRIES_FAILED_THRESHOLD,
	createConnect,
	defaultWaitBeforeRetry,
	fetchAuthToken,
	getBackoffDelayInMs,
	MAX_RECONNECT_JITTER,
	resumeAfterLogin,
	type ConnectController,
} from '@/reconnect';
import { setupRoomClientLimit } from '@/room-limit';
import { setupRoomPresence } from '@/room-presence';
import { createSharedWebSocketAdapter } from '@/shared-websocket';
import { isDevelopment, BLOG_ID } from '@/utilities/config';
import { WebSocketError } from '@/utilities/error';
import { Logger } from '@/utilities/logger';
import { SyncConnectionStatusEmitter } from '@/utilities/sync-event-emitter';
import { getWebSocketClosePolicy, getWebSocketCloseScope } from '@/websocket-close-policy';
import { isYjsModuleSet, setYjsModule } from '@/yjs-shim';

import type {
	ConnectionError,
	ConnectionStatus,
	ProviderCreator,
	ProviderCreatorOptions,
	ProviderCreatorResult,
	ProviderEventMap,
} from '@/types/sync';

export interface WebSocketConnectionConfig {
	options?: WebsocketProviderOptions;
	serverUrl: string;
}

interface WebSocketConnectionDependencies {
	PhysicalWebSocket?: typeof WebSocket;
	fetchToken?: ( syncObjectType: string, syncObjectId: string ) => Promise< string >;
	waitBeforeRetry?: ( delayInMs: number, signal?: AbortSignal ) => Promise< void >;
}

const defaultResult: ProviderCreatorResult = {
	destroy: () => {},
	on: () => {},
};

const logger = new Logger( 'websocket-client' );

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
	const fetchToken = dependencies.fetchToken ?? fetchAuthToken;
	const waitBeforeRetry = dependencies.waitBeforeRetry ?? defaultWaitBeforeRetry;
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

	const config: WebSocketConnectionConfig = {
		serverUrl,
		options: providerOptions,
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
				...config.options,
				awareness,
			};
			const provider = new WebsocketProvider( config.serverUrl, roomName, ydoc, options );
			const retryState = { attempts: 0, eligible: true };
			let connectController: ConnectController = {
				connect: async () => {},
				wakeRetry: () => {},
				cancelRetry: () => {},
				resume: () => {},
			};

			// Set when this connection voluntarily yields its slot because the room
			// is over its configured connection limit (see `setupRoomClientLimit`).
			// This yield is terminal: the close handler surfaces the limit modal and
			// does NOT reconnect. Reconnecting would re-occupy the slot, re-trigger
			// the eviction, and thrash the server (manifesting as a follow-on 4002
			// connection-limit rejection).
			let roomLimitExceeded = false;

			// Create a typed event emitter for our custom sync-connection-status event.
			const syncStatusEmitter = new SyncConnectionStatusEmitter();
			const getRetryStatusFields = () => ( {
				willAutoRetryInMs: getBackoffDelayInMs( retryState.attempts, reconnectJitter ),
				backgroundRetriesFailed: retryState.attempts >= BACKGROUND_RETRIES_FAILED_THRESHOLD,
			} );
			const handleTokenFetchFailure = ( errorCode: ConnectionError[ 'code' ] ): void => {
				hasConnectionError = true;
				const syncStatus = {
					status: 'disconnected' as const,
					error: new WebSocketError( errorCode ),
					...getRetryStatusFields(),
				};
				syncStatusEmitter.emit( syncStatus );
			};
			// Without retry metadata, Gutenberg leaves this error to the plugin's modal.
			const handleAuthRetriesStopped = (): void => {
				hasConnectionError = true;
				syncStatusEmitter.emit( {
					status: 'disconnected',
					error: new WebSocketError( 'authentication-retries-stopped' ),
				} );
			};

			const cleanupRoomClientLimit = setupRoomClientLimit( provider, roomName, exceeded => {
				roomLimitExceeded = exceeded;
			} );

			const cleanupRoomPresence = setupRoomPresence( provider, objectType, objectId );
			const cleanupBackgroundAwareness =
				objectId !== null ? setupBackgroundAwarenessRenewal( provider ) : () => {};

			let hasConnectionError = false;
			let lastGraceAt: number | null = null;

			const handleConnectionClose = ( event: CloseEvent | null ): void => {
				const closeCode = event?.code;
				const closeScope = getWebSocketCloseScope( event );
				const closePolicy = getWebSocketClosePolicy( closeScope, closeCode, roomLimitExceeded );
				hasConnectionError = true;
				lastGraceAt = null;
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
			// into the room. Reset backoff attempts, clear any retained error, and
			// emit a single 'connected'.
			const handleSync = ( synced: boolean ): void => {
				if ( ! synced ) {
					return;
				}
				retryState.attempts = 1;
				if ( hasConnectionError ) {
					hasConnectionError = false;
					syncStatusEmitter.emit( { status: 'connected' } );
				}
			};
			provider.on( 'sync', handleSync );

			// When returning to the tab: grant a connected socket one 30s grace window
			// (until a real message or reconnect updates wsLastMessageReceived), or
			// wake a stalled retry wait.
			const handleVisibilityChange = (): void => {
				if ( document.visibilityState !== 'visible' ) {
					return;
				}
				if ( provider.wsconnected ) {
					if ( provider.wsLastMessageReceived !== lastGraceAt ) {
						const now = Date.now();
						provider.wsLastMessageReceived = now;
						lastGraceAt = now;
					}
					return;
				}
				connectController.wakeRetry();
			};
			if ( typeof document !== 'undefined' ) {
				document.addEventListener( 'visibilitychange', handleVisibilityChange );
			}

			let disposed = false;
			const disposeProvider = (): void => {
				if ( disposed ) {
					return;
				}
				disposed = true;
				retryState.eligible = false;
				connectController.cancelRetry();
				resumeAfterLogin.delete( connectController.resume );
				if ( typeof document !== 'undefined' ) {
					document.removeEventListener( 'visibilitychange', handleVisibilityChange );
				}
				cleanupRoomClientLimit();
				cleanupRoomPresence();
				cleanupBackgroundAwareness();
				provider.off( 'connection-close', handleConnectionClose );
				provider.off( 'status', handleStatus );
				provider.off( 'sync', handleSync );
				syncStatusEmitter.destroy();
				provider.destroy();
			};

			connectController = createConnect( {
				provider,
				syncObjectType: objectType,
				syncObjectId: objectId ?? 'collection',
				retryState,
				reconnectJitter,
				fetchToken,
				waitBeforeRetry,
				onTokenFetchFailure: handleTokenFetchFailure,
				onAuthRetriesStopped: handleAuthRetriesStopped,
				onFatalConnectError: error => {
					logger.critical( 'Fatal WebSocket connection failure', { error } );
					disposeProvider();
				},
			} );
			resumeAfterLogin.add( connectController.resume );

			// Provide some debugging functions in development mode.
			if ( isDevelopment() ) {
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
