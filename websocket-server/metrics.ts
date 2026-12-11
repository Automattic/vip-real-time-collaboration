import http from 'http';
import {
	collectDefaultMetrics,
	exponentialBuckets,
	register,
	Counter,
	Gauge,
	Histogram,
} from 'prom-client';

import {
	getActiveClientCount,
	getActiveCollaboratorCount,
	getActiveConnectionCount,
} from './connection-limits';
import { monitorServerErrors } from './error-logging';
import { getRawDataSizeBytes, getRequestPathname } from './utils';

import type { DocumentSizeEvent } from './document-reset';
import type { ProtocolMessage } from './protocol';
import type { RawData, WebSocketServer } from 'ws';

/**
 * ------------------------------------------------------------
 * Constants
 * ------------------------------------------------------------
 */
const METRICS_MAINTENANCE_INTERVAL = 60 * 1000; // 60 seconds
const METRICS_NAMESPACE = 'wpvip_rtc';

/**
 * ------------------------------------------------------------
 * Constants with overrides from environment variables
 * ------------------------------------------------------------
 */
const metricsTrackReconnectsWindow =
	parseInt( process.env.METRICS_TRACK_RECONNECTS_WINDOW || '', 10 ) || 300;

/**
 * ------------------------------------------------------------
 * In Memory State
 * ------------------------------------------------------------
 */
let defaultMetricsRegistered = false;

// Track recent disconnections for reconnection time measurement
const recentDisconnects = new Map< string, number >(); // wp_client_id -> disconnect_timestamp

/**
 * ------------------------------------------------------------
 * Prometheus metrics
 * ------------------------------------------------------------
 */
const activeConnectionsGauge = new Gauge( {
	name: `${ METRICS_NAMESPACE }_active_connections`,
	help: 'Number of currently active WebSocket connections',
} );

const activeClientsGauge = new Gauge( {
	name: `${ METRICS_NAMESPACE }_active_clients`,
	help: 'Number of active clients (unique connections by wp_client_id)',
} );

const activeCollaboratorsGauge = new Gauge( {
	name: `${ METRICS_NAMESPACE }_active_collaborators`,
	help: 'Number of active collaborators (unique WordPress users by user_id)',
} );

const activeRoomConnectionsGauge = new Gauge( {
	name: `${ METRICS_NAMESPACE }_active_room_connections`,
	help: 'Number of active logical multiplex room connections',
} );

const peakRoomsPerConnectionHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_peak_rooms_per_connection`,
	help: 'Peak number of active logical room connections per multiplex connection',
	buckets: [ 0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 40 ],
} );

const messagesCounter = new Counter( {
	name: `${ METRICS_NAMESPACE }_messages_total`,
	help: 'Total number of WebSocket messages exchanged',
} );

const messageBytesCounter = new Counter( {
	name: `${ METRICS_NAMESPACE }_message_bytes_total`,
	help: 'Total bytes of WebSocket messages',
} );

const connectionCloseCounter = new Counter( {
	name: `${ METRICS_NAMESPACE }_connections_closed_total`,
	help: 'Total number of WebSocket connections closed',
	labelNames: [ 'code' ],
} );

const roomConnectionCloseCounter = new Counter( {
	name: `${ METRICS_NAMESPACE }_room_connections_closed_total`,
	help: 'Total number of logical multiplex room connections closed',
	labelNames: [ 'reason' ],
} );

const connectionFailuresCounter = new Counter( {
	name: `${ METRICS_NAMESPACE }_connection_failures_total`,
	help: 'Total number of WebSocket connection failures',
	labelNames: [ 'reason' ],
} );

const connectionDurationHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_connection_duration_seconds`,
	help: 'Duration of WebSocket connections in seconds',
	buckets: [ 1, 5, 15, 30, 60, 300, 900, 1800, 3600, 14400 ], // 1s to 4h
} );

const reconnectionTimeHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_reconnection_time_seconds`,
	help: 'Time between WebSocket disconnection and reconnection in seconds',
	buckets: [ 0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300 ], // 100ms to 5m
} );

const messageDurationHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_message_duration_seconds`,
	help: 'Time to handle one inbound multiplex message, by message type and room kind',
	labelNames: [ 'type', 'room_kind', 'is_collection' ],
	buckets: [ 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 3, 10 ], // 100µs to 10s
} );

const syncReplyBytesHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_sync_reply_bytes`,
	help: 'Size of each sync step 2 reply to a client, by room kind. A client with no document state receives the full document.',
	labelNames: [ 'room_kind', 'is_collection' ],
	buckets: exponentialBuckets( 1024, 4, 8 ), // 1 KiB to 16 MiB
} );

const documentBytesHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_document_bytes`,
	help: 'Size of a full document at each measurement, by room kind. The server measures a document each time it has applied about 256 KiB of updates to it.',
	labelNames: [ 'room_kind' ],
	buckets: exponentialBuckets( 16 * 1024, 2, 11 ), // 16 KiB to 16 MiB
} );

const documentSizeRatioHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_document_size_ratio`,
	help: 'Size of a full document divided by the size of its clean copy, by room kind. The server makes a clean copy only when a document is over the size limit. A ratio near 1 means that a reset cannot make the document smaller.',
	labelNames: [ 'room_kind' ],
	buckets: [ 1.5, 2, 3, 5, 10, 25, 50, 100, 250, 1000 ],
} );

const documentResetsCounter = new Counter( {
	name: `${ METRICS_NAMESPACE }_document_resets_total`,
	help: 'Total number of documents that the server reset because they were too large',
	labelNames: [ 'room_kind' ],
} );

const documentResetBytesHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_document_reset_bytes`,
	help: 'Size of a full document at the time the server reset it, by room kind',
	labelNames: [ 'room_kind' ],
	buckets: exponentialBuckets( 256 * 1024, 2, 8 ), // 256 KiB to 32 MiB
} );

const documentResetConnectionsHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_document_reset_connections`,
	help: 'Number of room connections that one document reset closed. Each one is a tab that must reload.',
	buckets: [ 1, 2, 3, 5, 10, 20, 50, 100 ],
} );

/**
 * ------------------------------------------------------------
 * Metrics tracking functions
 * ------------------------------------------------------------
 */
function reconcileConnectedClients( wss: WebSocketServer ): void {
	activeConnectionsGauge.set( getActiveConnectionCount( wss ) );
	activeClientsGauge.set( getActiveClientCount( wss ) );
	activeCollaboratorsGauge.set( getActiveCollaboratorCount( wss ) );
}

export function recordMessage( data: RawData, isBinary: boolean ): void {
	messagesCounter.inc();

	if ( isBinary ) {
		messageBytesCounter.inc( getRawDataSizeBytes( data ) );
	}
}

export type MessageType =
	| 'subscribe'
	| 'unsubscribe'
	| 'sync_step1'
	| 'sync_step2'
	| 'update'
	| 'awareness'
	| 'other';

export function getMessageType( message: ProtocolMessage ): MessageType {
	if ( message.type === 'subscribe' || message.type === 'unsubscribe' ) {
		return message.type;
	}
	if ( message.type !== 'data' ) {
		return 'other';
	}

	// A data payload is an unchanged y-websocket message. Its first byte is the
	// message type (0 sync, 1 awareness). For a sync message, the second byte is
	// the sync type (0 step 1, 1 step 2, 2 update). Each value fits in one varint byte.
	const [ messageType, syncType ] = message.payload;
	if ( messageType === 1 ) {
		return 'awareness';
	}
	if ( messageType !== 0 ) {
		return 'other';
	}
	switch ( syncType ) {
		case 0:
			return 'sync_step1';
		case 1:
			return 'sync_step2';
		case 2:
			return 'update';
		default:
			return 'other';
	}
}

export interface RoomLabels {
	room_kind:
		| 'postType/post'
		| 'postType/other'
		| 'taxonomy/category'
		| 'taxonomy/post_tag'
		| 'taxonomy/other'
		| 'root/comment'
		| 'root/other'
		| 'other';
	is_collection: 'true' | 'false';
}

export const UNKNOWN_ROOM_LABELS: RoomLabels = { room_kind: 'other', is_collection: 'false' };

// Room names are `site-{blogId}/{entityKind}/{entityName}-{objectId}`, where the
// object ID is a post ID or `collection`.
const ROOM_NAME_PATTERN = /^site-\d+\/([^/]+)\/(.+)-(\d+|collection)$/;

// A logged-in user can get a signed grant for a room with any entity kind and
// name, so the text of a room name must never become a label value. Each
// entity type that is not in this list maps to an `other` value.
const KNOWN_ROOM_KINDS = new Map< string, RoomLabels[ 'room_kind' ] >( [
	[ 'postType/post', 'postType/post' ],
	[ 'taxonomy/category', 'taxonomy/category' ],
	[ 'taxonomy/post_tag', 'taxonomy/post_tag' ],
	[ 'root/comment', 'root/comment' ],
] );
const OTHER_ROOM_KINDS = new Map< string, RoomLabels[ 'room_kind' ] >( [
	[ 'postType', 'postType/other' ],
	[ 'taxonomy', 'taxonomy/other' ],
	[ 'root', 'root/other' ],
] );

export function getRoomLabels( room: string ): RoomLabels {
	const match = ROOM_NAME_PATTERN.exec( room );
	if ( ! match ) {
		return UNKNOWN_ROOM_LABELS;
	}
	const [ , entityKind = '', entityName = '', objectId ] = match;
	const roomKind =
		KNOWN_ROOM_KINDS.get( `${ entityKind }/${ entityName }` ) ?? OTHER_ROOM_KINDS.get( entityKind );
	if ( ! roomKind ) {
		return UNKNOWN_ROOM_LABELS;
	}
	return { room_kind: roomKind, is_collection: objectId === 'collection' ? 'true' : 'false' };
}

export function recordMessageDuration(
	type: MessageType,
	roomLabels: RoomLabels,
	durationSeconds: number
): void {
	messageDurationHistogram.observe( { type, ...roomLabels }, durationSeconds );
}

export function recordSyncReplyBytes( roomLabels: RoomLabels, bytes: number ): void {
	syncReplyBytesHistogram.observe( { ...roomLabels }, bytes );
}

/**
 * Record one measurement of a document. A reset is also logged with its room,
 * because a metric cannot name the room.
 */
export function recordDocumentSize( event: DocumentSizeEvent ): void {
	const { room_kind: roomKind } = getRoomLabels( event.room );
	documentBytesHistogram.observe( { room_kind: roomKind }, event.bytes );
	if ( event.cleanBytes !== null && event.cleanBytes > 0 ) {
		documentSizeRatioHistogram.observe( { room_kind: roomKind }, event.bytes / event.cleanBytes );
	}
	if ( ! event.reset ) {
		return;
	}

	documentResetsCounter.inc( { room_kind: roomKind } );
	documentResetBytesHistogram.observe( { room_kind: roomKind }, event.bytes );
	documentResetConnectionsHistogram.observe( event.connections );
	// eslint-disable-next-line no-console
	console.warn(
		JSON.stringify( {
			timestamp: new Date().toISOString(),
			level: 'warn',
			service: 'vip-rtc-websocket-server',
			event: 'document_reset',
			pid: process.pid,
			room: event.room,
			bytes: event.bytes,
			clean_bytes: event.cleanBytes,
			connections: event.connections,
		} )
	);
}

export function recordRoomOpen(): void {
	activeRoomConnectionsGauge.inc();
}

export function recordRoomClose(): void {
	activeRoomConnectionsGauge.dec();
}

export type RoomConnectionCloseReason =
	| 'authorization_rejected' // A room attempt failed grant or authorization checks.
	| 'grant_expired' // A valid matching grant expired before adapter creation.
	| 'client_unsubscribe' // A known active room received a client unsubscribe.
	| 'server_room_close' // An active adapter closed outside client or physical cleanup.
	| 'document_reset' // The server reset a document that was too large.
	| 'physical_connection_close'; // Physical cleanup closed an active room adapter.

export function recordRoomConnectionClose( reason: RoomConnectionCloseReason ): void {
	roomConnectionCloseCounter.inc( { reason } );
}

export function recordPeakRoomsPerConnection( peakRooms: number ): void {
	peakRoomsPerConnectionHistogram.observe( peakRooms );
}

export function recordConnectionFailure( reason: string ): void {
	connectionFailuresCounter.inc( { reason } );
}

export function recordConnectionOpen(
	wss: WebSocketServer,
	{ wpClientId }: { wpClientId: string | null }
): void {
	activeConnectionsGauge.inc();
	activeClientsGauge.set( getActiveClientCount( wss ) );
	activeCollaboratorsGauge.set( getActiveCollaboratorCount( wss ) );
	checkReconnection( wpClientId );
}

export function recordConnectionClose(
	wss: WebSocketServer,
	{
		code,
		connectionStartTime,
		wpClientId,
	}: { code: number; connectionStartTime: number; wpClientId: string | null }
): void {
	activeConnectionsGauge.dec();
	activeClientsGauge.set( getActiveClientCount( wss ) );
	activeCollaboratorsGauge.set( getActiveCollaboratorCount( wss ) );
	connectionCloseCounter.inc( { code: code.toString() } );

	const now = Date.now();
	const durationSeconds = ( now - connectionStartTime ) / 1000;
	connectionDurationHistogram.observe( durationSeconds );

	trackDisconnection( wpClientId, now );
}

/**
 * Store a disconnect event (cleanup handled by global interval)
 */
function trackDisconnection( wpClientId: string | null, timestamp: number ): void {
	if ( ! wpClientId ) {
		return;
	}

	recentDisconnects.set( wpClientId, timestamp );
}

/**
 * Global cleanup process - removes old disconnect entries
 */
function cleanupOldDisconnects(): void {
	const now = Date.now();
	const cleanupThreshold = ( metricsTrackReconnectsWindow + 10 ) * 1000;

	recentDisconnects.forEach( ( disconnectTime, wpClientId ) => {
		if ( now - disconnectTime > cleanupThreshold ) {
			recentDisconnects.delete( wpClientId );
		}
	} );
}

/**
 * Check for reconnection and record metric if found
 */
function checkReconnection( wpClientId: string | null ): void {
	if ( ! wpClientId ) {
		return;
	}

	const disconnectTime = recentDisconnects.get( wpClientId );
	const now = Date.now();

	if ( disconnectTime && now - disconnectTime <= metricsTrackReconnectsWindow * 1000 ) {
		const reconnectionTimeSeconds = ( now - disconnectTime ) / 1000;
		reconnectionTimeHistogram.observe( reconnectionTimeSeconds );

		// Remove from map since we found the reconnection
		recentDisconnects.delete( wpClientId );
	}
}

/**
 * ------------------------------------------------------------
 * Server & Maintenance
 * ------------------------------------------------------------
 */
export function createMetricsServer(): http.Server {
	if ( ! defaultMetricsRegistered ) {
		collectDefaultMetrics();
		defaultMetricsRegistered = true;
	}

	// This is technically a type mismatch, but the function is async for syntactic
	// benefits. Node.js ignores the return value of the function and manages the
	// lifecycle of the request via `res` -- e.g., when `res.end()` is called, not
	// when the promise resolves.
	//
	// eslint-disable-next-line @typescript-eslint/no-misused-promises
	const server = http.createServer( async ( request, response ) => {
		const pathname = getRequestPathname( request );

		if ( pathname === '/metrics' ) {
			/**
			 * Prometheus metrics endpoint
			 */
			response.writeHead( 200, { 'Content-Type': register.contentType } );
			response.end( await register.metrics() );
			return;
		}

		/**
		 * Return 404 for unknown paths
		 */
		response.writeHead( 404, { 'Content-Type': 'text/plain' } );
		response.end( 'Not Found' );
	} );
	monitorServerErrors( server, 'metrics' );
	return server;
}

/**
 * Perform maintenance operations for metrics in a loop:
 * - Cleanup old disconnect entries
 * - Reconcile connected clients
 */
export function startMetricsMaintenanceLoop( wss: WebSocketServer ): void {
	setInterval( () => {
		cleanupOldDisconnects();
		reconcileConnectedClients( wss );
	}, METRICS_MAINTENANCE_INTERVAL );
}
