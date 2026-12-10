import { messageAwareness, messageSync, type WebsocketProvider } from 'y-websocket';

// 7s + 20s idle keepalive = 27s < 30s server awareness timeout.
const RENEW_INTERVAL_MS = 7_000;

/**
 * Keep a hidden tab's presence alive in shared entity rooms when browser timer
 * throttling stalls y-protocols' 15s interval, by renewing on inbound room frames.
 */
export function setupBackgroundAwarenessRenewal( provider: WebsocketProvider ): () => void {
	const { awareness } = provider;
	let lastLocalUpdateAt = Date.now();

	const onUpdate = ( { added, updated }: { added: number[]; updated: number[] } ): void => {
		if ( added.includes( awareness.clientID ) || updated.includes( awareness.clientID ) ) {
			lastLocalUpdateAt = Date.now();
		}
	};

	const maybeRenew = ( emitSynced: boolean ): void => {
		const localState = awareness.getLocalState();
		if (
			! emitSynced ||
			! provider.wsconnected ||
			typeof document === 'undefined' ||
			document.visibilityState !== 'hidden' ||
			awareness.getStates().size <= 1 ||
			localState === null ||
			Date.now() - lastLocalUpdateAt < RENEW_INTERVAL_MS
		) {
			return;
		}
		// Same call y-protocols' timer uses: bumps clock without emitting `change`.
		awareness.setLocalState( localState );
	};

	const wrap = ( type: typeof messageSync | typeof messageAwareness ): ( () => void ) => {
		// eslint-disable-next-line security/detect-object-injection
		const original = provider.messageHandlers[ type ];
		if ( ! original ) {
			return () => {};
		}
		// eslint-disable-next-line security/detect-object-injection
		provider.messageHandlers[ type ] = ( encoder, decoder, target, emitSynced, msgType ) => {
			original( encoder, decoder, target, emitSynced, msgType );
			maybeRenew( emitSynced );
		};
		return () => {
			// eslint-disable-next-line security/detect-object-injection
			provider.messageHandlers[ type ] = original;
		};
	};

	const restoreSync = wrap( messageSync );
	const restoreAwareness = wrap( messageAwareness );
	awareness.on( 'update', onUpdate );

	return () => {
		awareness.off( 'update', onUpdate );
		restoreSync();
		restoreAwareness();
	};
}
