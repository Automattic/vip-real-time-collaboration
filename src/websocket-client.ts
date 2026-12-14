/**
 * External dependencies
 */
import apiFetch from '@wordpress/api-fetch';
import { addAction, hasAction } from '@wordpress/hooks';
import { __ } from '@wordpress/i18n';
import { WebsocketProvider, type WebsocketProviderOptions } from 'y-websocket';

import { setupBackgroundAwarenessRenewal } from '@/background-awareness';
import { createSharedWebSocketAdapter } from '@/shared-websocket';
import {
	isDevelopment,
	BLOG_ID,
	ROOM_PRESENCE_HEARTBEAT_KEY,
	WEBSOCKET_PROVIDER_MAX_BACKOFF_IN_MS,
} from '@/utilities/config';
import { generateUUID } from '@/utilities/crypto';
import { WebSocketError, getErrorMessage, getTokenFetchErrorCode } from '@/utilities/error';
import { memoizeFn } from '@/utilities/function';
import { Logger } from '@/utilities/logger';
import {
	getMaxClientsPerRoom,
	isLimitEnforced,
	isLocalClientWithinLimit,
	readPresences,
	type RoomLimitPresence,
} from '@/utilities/room-client-limit';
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

/**
 * Creates a client ID generator with in-memory storage
 */
const getWpClientId = memoizeFn( (): string => generateUUID() );

const logger = new Logger( 'websocket-client' );

/**
 * Fetch a fresh authentication token from the REST API.
 */
async function fetchAuthToken( syncObjectType: string, syncObjectId: string ): Promise< string > {
	const data = await apiFetch< { token: string } >( {
		path: '/vip-rtc/v1/websocket/auth',
		method: 'POST',
		data: {
			syncObjectType,
			syncObjectId,
			wpClientId: getWpClientId(),
		},
	} );

	if ( ! data.token ) {
		throw new Error( __( 'No auth token returned', 'vip-real-time-collaboration' ) );
	}

	return data.token;
}

/**
 * Reconnect attempt count at which the provider signals
 * `backgroundRetriesFailed: true` so Gutenberg's default disconnection modal
 * becomes visible. Counts start at 1, so this allows three failed retries.
 */
const BACKGROUND_RETRIES_FAILED_THRESHOLD = 4;

/**
 * A room close resets backoff attempts only when the room stayed synced at
 * least this long, so a room closed right after each sync keeps backing off.
 * The close handler compares wall-clock times, because background tabs
 * throttle timers.
 */
const MIN_STABLE_SYNC_MS = 2000;

/**
 * Minimum elapsed retry wait before returning to the tab can wake it early.
 * Matches the 2s base backoff so rapid tab-switching cannot bypass backoff.
 */
const MIN_VISIBLE_RETRY_GAP_MS = 2000;

function defaultWaitBeforeRetry( delayInMs: number, signal?: AbortSignal ): Promise< void > {
	return new Promise( resolve => {
		const finish = (): void => {
			clearTimeout( timerId );
			signal?.removeEventListener( 'abort', finish );
			resolve();
		};
		const timerId = setTimeout( finish, delayInMs );
		signal?.addEventListener( 'abort', finish, { once: true } );
	} );
}

/**
 * How long to let awareness (presence) settle after a change before deciding
 * whether the local client is over the room's connection limit. Coalesces
 * the burst of awareness updates that arrives when peers connect.
 */
const ROOM_LIMIT_SETTLE_DELAY_MS = 1500;

/**
 * Each page makes its reconnect delays up to this fraction longer, by one
 * random amount drawn when the page creates its connection. Clients that drop
 * together come back spread out, while the rooms of one page keep retrying
 * together. Delays never get shorter, so a struggling server never gets
 * retries sooner.
 */
const MAX_RECONNECT_JITTER = 0.5;

function getBackoffDelayInMs( attempts: number, reconnectJitter: number ): number {
	const cappedDelayInMs = Math.min( 1000 * 2 ** attempts, WEBSOCKET_PROVIDER_MAX_BACKOFF_IN_MS );
	// Apply the jitter after the cap, so that clients at the cap also spread out.
	return Math.round( cappedDelayInMs * ( 1 + reconnectJitter ) );
}

interface ConnectOptions {
	provider: WebsocketProvider;
	syncObjectType: string;
	syncObjectId: string;
	retryState: { attempts: number; eligible: boolean };
	reconnectJitter: number;
	fetchToken: ( syncObjectType: string, syncObjectId: string ) => Promise< string >;
	waitBeforeRetry: ( delayInMs: number, signal?: AbortSignal ) => Promise< void >;
	onTokenFetchFailure: ( errorCode: ConnectionError[ 'code' ] ) => void;
	onAuthRetriesStopped: () => void;
	onFatalConnectError: ( error: unknown ) => void;
}

interface ConnectController {
	connect: () => Promise< void >;
	wakeRetry: () => void;
	cancelRetry: () => void;
	resume: () => void;
}

/**
 * Configure the websocket provider to use auth token for websocket connection.
 * Implement exponential backoff for reconnect attempts since we are opting out
 * of the built-in reconnect logic by disabling `provider.shouldConnect`.
 */
function createConnect( {
	provider,
	syncObjectType,
	syncObjectId,
	retryState,
	reconnectJitter,
	fetchToken,
	waitBeforeRetry,
	onTokenFetchFailure,
	onAuthRetriesStopped,
	onFatalConnectError,
}: ConnectOptions ): ConnectController {
	let hasAttemptedConnect = false;
	let retryStartedAt = 0;
	let retryAbort: AbortController | null = null;
	let stoppedOnAuthDenial = false;

	const connect = async (): Promise< void > => {
		if ( ! retryState.eligible || retryAbort !== null ) {
			return;
		}
		stoppedOnAuthDenial = false;

		if ( hasAttemptedConnect ) {
			const backoffDelayInMs = getBackoffDelayInMs( retryState.attempts, reconnectJitter );
			logger.warn(
				`Attempting to reconnect to WebSocket in ${ Math.floor( backoffDelayInMs / 1000 ) }s...`
			);
			retryStartedAt = Date.now();
			retryAbort = new AbortController();
			try {
				await waitBeforeRetry( backoffDelayInMs, retryAbort.signal );
			} finally {
				retryAbort = null;
			}
			if ( ! retryState.eligible ) {
				return;
			}
		}

		hasAttemptedConnect = true;
		retryState.attempts += 1;

		let authToken: string;
		try {
			authToken = await fetchToken( syncObjectType, syncObjectId );
		} catch ( error: unknown ) {
			logger.error(
				`${ __(
					'Failed to fetch auth token and connect to WebSocket',
					'vip-real-time-collaboration'
				) }: ${ getErrorMessage( error ) }`
			);
			if ( retryState.eligible ) {
				const errorCode = getTokenFetchErrorCode( error );
				// Stop on an auth denial where Gutenberg would reveal its modal, so the
				// plugin's modal shows the stop instead of a stale countdown.
				if (
					errorCode === 'authentication-failed' &&
					retryState.attempts >= BACKGROUND_RETRIES_FAILED_THRESHOLD
				) {
					stoppedOnAuthDenial = true;
					onAuthRetriesStopped();
					return;
				}
				// Token fetch failures do not trigger y-websocket's connection-close event.
				onTokenFetchFailure( errorCode );
				// Keep the initial provider creation detached from a REST outage.
				void connect().catch( () => {} );
			}
			return;
		}

		if ( ! retryState.eligible ) {
			return;
		}

		try {
			provider.params = {
				auth: authToken,
			};
			provider.connect();

			// Disable provider#shouldConnect to prevent websocket from attempting to
			// reconnect before the new auth token is fetched (they are short-lived).
			// When provider.connect() runs it updates provider#shouldConnect to true.
			provider.shouldConnect = false;
		} catch ( error: unknown ) {
			onFatalConnectError( error );
			throw error;
		}
	};

	const wakeRetry = (): void => {
		if ( retryAbort && Date.now() - retryStartedAt >= MIN_VISIBLE_RETRY_GAP_MS ) {
			retryAbort.abort();
		}
	};

	const cancelRetry = (): void => {
		retryAbort?.abort();
	};

	// Try once, without a backoff, after the room stopped on an auth denial.
	// `attempts` stays past the threshold, so another denial stops it again.
	const resume = (): void => {
		if ( ! stoppedOnAuthDenial ) {
			return;
		}
		hasAttemptedConnect = false;
		void connect().catch( () => {} );
	};

	return { connect, wakeRetry, cancelRetry, resume };
}

/**
 * The `resume` function of every room open on this page. After a new login,
 * including one in another tab, the next Heartbeat tick fails its stale nonce
 * and fires `heartbeat.nonces-expired`, so a room stopped on an auth denial
 * tries once more.
 */
const resumeAfterLogin = new Set< () => void >();
addAction( 'heartbeat.nonces-expired', 'vip-rtc/resume-after-login', () => {
	resumeAfterLogin.forEach( resume => resume() );
} );

/**
 * Wire up cooperative, client-side enforcement of the per-room collaborator
 * limit (see {@link getMaxClientsPerRoom}).
 *
 * Every client reads Gutenberg's own `collaboratorInfo` awareness field for
 * each connection's join time and runs the same deterministic ranking over the
 * shared awareness state. Connections that sort past the configured limit
 * disconnect themselves; the yield is terminal (the close handler does not
 * reconnect), so a yielded user must reload to retry. We never write to
 * awareness — doing so would require registering a field equality check with
 * Gutenberg.
 *
 * This is best-effort only: simultaneous joins can briefly exceed the limit
 * before awareness settles, and a modified client can ignore the cap entirely.
 * Authoritative enforcement must live on the server.
 *
 * @param {WebsocketProvider}        provider   The room's provider.
 * @param {string}                   roomName   The sync room name.
 * @param {(exceeded: boolean)=>void} onChange  Called with whether the local client is over the limit.
 * @return {() => void} Cleanup function that detaches listeners.
 */
function setupRoomClientLimit(
	provider: WebsocketProvider,
	roomName: string,
	onChange: ( exceeded: boolean ) => void
): () => void {
	const limit = getMaxClientsPerRoom( roomName );
	if ( ! isLimitEnforced( limit ) ) {
		return () => {};
	}

	const { awareness } = provider;

	// Ranking uses Gutenberg's `collaboratorInfo.enteredAt`, which is each
	// client's own wall clock, so first-come-first-served ordering is only as
	// accurate as the clients' clocks agree. Skew can change who keeps the slot
	// when two users join close together; the `clientId` tie-break keeps the
	// ranking deterministic but not skew-proof. This is an accepted tradeoff for
	// best-effort, client-side enforcement — authoritative ordering would require
	// the server to stamp join order (see VIP-3150).
	let settleTimer: ReturnType< typeof setTimeout > | null = null;

	const evaluate = (): void => {
		settleTimer = null;

		// Only act while connected. On disconnect, awareness collapses to just our
		// own state and would otherwise read as within the limit.
		if ( ! provider.wsconnected ) {
			return;
		}

		const presences: RoomLimitPresence[] = readPresences( awareness.getStates() );
		const withinLimit = isLocalClientWithinLimit( presences, awareness.clientID, limit );

		onChange( ! withinLimit );

		if ( ! withinLimit ) {
			logger.warn(
				`Room ${ roomName } is at its connection limit (${ limit }); disconnecting this client.`
			);
			provider.disconnect();
		}
	};

	const scheduleEvaluate = (): void => {
		if ( settleTimer !== null ) {
			clearTimeout( settleTimer );
		}
		settleTimer = setTimeout( evaluate, ROOM_LIMIT_SETTLE_DELAY_MS );
	};

	// Re-evaluate whenever the socket (re)connects, not only on awareness change.
	// Awareness state may already be present, or have arrived before the socket
	// finished opening, in which case `evaluate` would otherwise have bailed on
	// `! provider.wsconnected` with nothing left to re-trigger it.
	const onStatus = ( event: { status?: string } ): void => {
		if ( event?.status === 'connected' ) {
			scheduleEvaluate();
		}
	};

	awareness.on( 'change', scheduleEvaluate );
	provider.on( 'status', onStatus );

	return () => {
		if ( settleTimer !== null ) {
			clearTimeout( settleTimer );
		}
		awareness.off( 'change', scheduleEvaluate );
		provider.off( 'status', onStatus );
	};
}

/**
 * The provider of every room open on this page, keyed by post ID. Reported on
 * each heartbeat (see `@/utilities/room-presence`).
 */
const openRooms = new Map< number, WebsocketProvider >();

/**
 * Report this tab's room on the heartbeat (see `@/utilities/room-presence`),
 * so server code can ask whether more than one person is editing the post.
 *
 * @param {WebsocketProvider} provider   The room's provider.
 * @param {string}            objectType The room's object type.
 * @param {string}            objectId   The room's object ID.
 * @return {() => void} Cleanup function.
 */
function setupRoomPresence(
	provider: WebsocketProvider,
	objectType: string,
	objectId: string | null
): () => void {
	const postId = objectType.startsWith( 'postType/' ) ? parseInt( objectId ?? '', 10 ) : 0;

	if ( postId <= 0 ) {
		return () => {};
	}

	openRooms.set( postId, provider );

	// Report the connected rooms on every heartbeat. Registered once per page.
	if ( ! hasAction( 'heartbeat.send', 'vip-rtc/room-presence' ) ) {
		function addToHeartbeat( data: Record< string, unknown > ) {
			const postIds = Array.from( openRooms, ( [ id, { wsconnected } ] ) => [ id, wsconnected ] )
				.filter( ( [ _id, isConnected ] ) => isConnected )
				.map( ( [ id ] ) => id );

			// Add to heartbeat payload.
			if ( postIds.length > 0 ) {
				data[ ROOM_PRESENCE_HEARTBEAT_KEY ] = postIds;
			}
		}

		addAction( 'heartbeat.send', 'vip-rtc/room-presence', addToHeartbeat );
	}

	return () => openRooms.delete( postId );
}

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

			// When returning to the tab, wake a stalled retry wait.
			const handleVisibilityChange = (): void => {
				if ( document.visibilityState === 'visible' ) {
					connectController.wakeRetry();
				}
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
