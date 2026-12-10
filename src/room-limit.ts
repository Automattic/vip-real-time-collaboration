import { Logger } from '@/utilities/logger';
import {
	getMaxClientsPerRoom,
	isLimitEnforced,
	isLocalClientWithinLimit,
	readPresences,
	type RoomLimitPresence,
} from '@/utilities/room-client-limit';

import type { WebsocketProvider } from 'y-websocket';

const logger = new Logger( 'websocket-client' );

/**
 * How long to let awareness (presence) settle after a change before deciding
 * whether the local client is over the room's connection limit. Coalesces
 * the burst of awareness updates that arrives when peers connect.
 */
const ROOM_LIMIT_SETTLE_DELAY_MS = 1500;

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
export function setupRoomClientLimit(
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
