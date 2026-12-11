/**
 * Remembers which page loads joined each room, so that a page load from
 * before a document reset cannot join the room again.
 *
 * The problem. A document reset closes each connection of a room with code
 * 4007, and each of those tabs asks the person to reload. A tab that was not
 * connected at that time gets no 4007, for example a laptop that was asleep.
 * When that tab connects again, it would join the clean document without a
 * message. Text that the tab had not yet sent would go away, and its undo
 * history would stop working. See `document-reset.ts`.
 *
 * The approach. Each page load has its own client ID in its tokens, and a
 * reload makes a new one. The session records each client ID that joins a
 * room. When the room is reset, each client ID that the room has seen becomes
 * "from before the reset". A later `subscribe` with such an ID gets 4007, so
 * that tab shows the same reload message with its document as it was.
 *
 * The limits. The record of a room goes away when its last connection closes
 * without a reset, and all records go away when the server restarts. A tab
 * from before that time joins as a normal tab. That is safe for the document,
 * because the clean document and the document of the tab merge correctly.
 */

import { isCollectionRoom } from './collection-room';

// The server remembers the client IDs of a reset for this long. A tab that
// was asleep for longer joins as a normal tab.
const RESET_MEMORY_MS = 24 * 60 * 60 * 1000;

// A room that never becomes empty would collect client IDs without end. Above
// this number, the room forgets the oldest client IDs that are not connected.
const MAX_VISITORS_PER_ROOM = 10_000;

interface RoomVisitors {
	/** Open connections of each client ID. 0 means that it joined earlier and is not connected now. */
	connections: Map< string, number >;
	/** Open connections of all client IDs. */
	open: number;
}

const visitors = new Map< string, RoomVisitors >();
const visitorsBeforeReset = new Map<
	string,
	{ clientIds: Set< string >; timer: NodeJS.Timeout }
>();

// Collection rooms are never reset, and they almost never become empty.
function isTracked( room: string, clientId: string ): boolean {
	return clientId !== '' && ! isCollectionRoom( room );
}

/** True when the page load was in the room before the server reset its document. */
export function wasInRoomBeforeReset( room: string, clientId: string ): boolean {
	return visitorsBeforeReset.get( room )?.clientIds.has( clientId ) ?? false;
}

function forgetOldestIdleVisitor( room: RoomVisitors ): void {
	for ( const [ clientId, count ] of room.connections ) {
		if ( count === 0 ) {
			room.connections.delete( clientId );
			return;
		}
	}
}

export function recordRoomJoin( room: string, clientId: string ): void {
	if ( ! isTracked( room, clientId ) ) {
		return;
	}

	let roomVisitors = visitors.get( room );
	if ( ! roomVisitors ) {
		roomVisitors = { connections: new Map(), open: 0 };
		visitors.set( room, roomVisitors );
	}

	roomVisitors.connections.set( clientId, ( roomVisitors.connections.get( clientId ) ?? 0 ) + 1 );
	roomVisitors.open += 1;

	if ( roomVisitors.connections.size > MAX_VISITORS_PER_ROOM ) {
		forgetOldestIdleVisitor( roomVisitors );
	}
}

function rememberVisitorsBeforeReset( room: string, clientIds: string[] ): void {
	const record = visitorsBeforeReset.get( room );
	clearTimeout( record?.timer );
	const timer = setTimeout( () => {
		visitorsBeforeReset.delete( room );
	}, RESET_MEMORY_MS );
	// The timer must not keep the process alive at shutdown.
	timer.unref();

	visitorsBeforeReset.set( room, {
		clientIds: new Set( [ ...( record?.clientIds ?? [] ), ...clientIds ] ),
		timer,
	} );
}

/**
 * Record that a connection left a room. `wasReset` is true when the server
 * closed the connection because it reset the document of the room.
 */
export function recordRoomLeave( room: string, clientId: string, wasReset: boolean ): void {
	const roomVisitors = visitors.get( room );
	const count = roomVisitors?.connections.get( clientId );
	if ( ! roomVisitors || count === undefined || count === 0 ) {
		return;
	}

	roomVisitors.connections.set( clientId, count - 1 );
	roomVisitors.open -= 1;

	if ( wasReset ) {
		// Each connection that the reset closed reports here. A client ID that is
		// not connected now was in the room before the reset. A client ID that is
		// still connected either reports next, or it joined after the reset and
		// has the clean document.
		const idleClientIds = Array.from( roomVisitors.connections )
			.filter( ( [ , connections ] ) => connections === 0 )
			.map( ( [ idleClientId ] ) => idleClientId );
		rememberVisitorsBeforeReset( room, idleClientIds );
		for ( const idleClientId of idleClientIds ) {
			roomVisitors.connections.delete( idleClientId );
		}
	}

	if ( roomVisitors.open === 0 ) {
		visitors.delete( room );
	}
}

/** Forget all visitors. For tests. */
export function clearRoomVisitors(): void {
	visitors.clear();
	for ( const { timer } of visitorsBeforeReset.values() ) {
		clearTimeout( timer );
	}
	visitorsBeforeReset.clear();
}
