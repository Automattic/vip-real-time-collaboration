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
	labelNames: [ 'type', 'room_kind' ],
	buckets: [ 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 3, 10 ], // 100µs to 10s
} );

const syncReplyBytesHistogram = new Histogram( {
	name: `${ METRICS_NAMESPACE }_sync_reply_bytes`,
	help: 'Size of each sync step 2 reply to a client, by room kind. A client with no document state receives the full document.',
	labelNames: [ 'room_kind' ],
	buckets: exponentialBuckets( 1024, 4, 8 ), // 1 KiB to 16 MiB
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

// Room names are `site-{blogId}/{entityKind}/{entityName}-{objectId}`, where the
// object ID is a post ID or `collection`. Dropping the blog and post IDs keeps
// the label bounded by the site's entity types: `postType/post` for one post, and
// `postType/wp_block:collection` for a collection.
const ROOM_NAME_PATTERN = /^site-\d+\/([^/]+\/.+)-(\d+|collection)$/;

export function getRoomKind( room: string ): string {
	const match = ROOM_NAME_PATTERN.exec( room );
	if ( ! match ) {
		return 'other';
	}
	const [ , entityType = 'other', objectId ] = match;
	return objectId === 'collection' ? `${ entityType }:collection` : entityType;
}

export function recordMessageDuration(
	type: MessageType,
	roomKind: string,
	durationSeconds: number
): void {
	messageDurationHistogram.observe( { type, room_kind: roomKind }, durationSeconds );
}

export function recordSyncReplyBytes( roomKind: string, bytes: number ): void {
	syncReplyBytesHistogram.observe( { room_kind: roomKind }, bytes );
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
