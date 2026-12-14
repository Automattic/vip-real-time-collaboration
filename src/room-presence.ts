import { addAction, hasAction } from '@wordpress/hooks';

import { ROOM_PRESENCE_HEARTBEAT_KEY } from '@/utilities/config';

import type { WebsocketProvider } from 'y-websocket';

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
export function setupRoomPresence(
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
