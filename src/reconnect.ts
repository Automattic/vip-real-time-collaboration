import apiFetch from '@wordpress/api-fetch';
import { addAction } from '@wordpress/hooks';
import { __ } from '@wordpress/i18n';

import { WEBSOCKET_PROVIDER_MAX_BACKOFF_IN_MS } from '@/utilities/config';
import { generateUUID } from '@/utilities/crypto';
import { getErrorMessage, getTokenFetchErrorCode } from '@/utilities/error';
import { memoizeFn } from '@/utilities/function';
import { Logger } from '@/utilities/logger';

import type { ConnectionError } from '@/types/sync';
import type { WebsocketProvider } from 'y-websocket';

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
export const BACKGROUND_RETRIES_FAILED_THRESHOLD = 4;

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
 * Each page makes its reconnect delays up to this fraction longer, by one
 * random amount drawn when the page creates its connection. Clients that drop
 * together come back spread out, while the rooms of one page keep retrying
 * together. Delays never get shorter, so a struggling server never gets
 * retries sooner.
 */
export const MAX_RECONNECT_JITTER = 0.5;

export function getBackoffDelayInMs( attempts: number, reconnectJitter: number ): number {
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
	fetchToken?: ( syncObjectType: string, syncObjectId: string ) => Promise< string >;
	waitBeforeRetry?: ( delayInMs: number, signal?: AbortSignal ) => Promise< void >;
	onTokenFetchFailure: ( errorCode: ConnectionError[ 'code' ] ) => void;
	onAuthRetriesStopped: () => void;
	onFatalConnectError: ( error: unknown ) => void;
}

interface ConnectController {
	connect: () => Promise< void >;
	wakeRetry: () => void;
	dispose: () => void;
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
 * Configure the websocket provider to use auth token for websocket connection.
 * Implement exponential backoff for reconnect attempts since we are opting out
 * of the built-in reconnect logic by disabling `provider.shouldConnect`.
 */
export function createConnect( {
	provider,
	syncObjectType,
	syncObjectId,
	retryState,
	reconnectJitter,
	fetchToken = fetchAuthToken,
	waitBeforeRetry = defaultWaitBeforeRetry,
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

	// Try once, without a backoff, after the room stopped on an auth denial.
	// `attempts` stays past the threshold, so another denial stops it again.
	const resume = (): void => {
		if ( ! stoppedOnAuthDenial ) {
			return;
		}
		hasAttemptedConnect = false;
		void connect().catch( () => {} );
	};
	resumeAfterLogin.add( resume );

	// Stop a pending retry wait, and stop trying again after a new login.
	const dispose = (): void => {
		retryAbort?.abort();
		resumeAfterLogin.delete( resume );
	};

	return { connect, wakeRetry, dispose };
}
