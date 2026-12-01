import { docs, setupWSConnection } from '@y/websocket-server/utils';
import { TokenExpiredError } from 'jsonwebtoken';
import { WebSocket, type RawData } from 'ws';

import {
	verifyTokenGrant,
	verifyTokenGrantIgnoringExpiration,
	type SyncTokenPayload,
} from './auth';
import { CONNECTION_TIMEOUT_CLOSE } from './config';
import {
	getMessageType,
	UNKNOWN_ROOM_LABELS,
	getRoomLabels,
	recordConnectionFailure,
	recordMessageDuration,
	recordPeakRoomsPerConnection,
	recordRoomClose,
	recordRoomConnectionClose,
	recordRoomOpen,
	recordSyncReplyBytes,
	type RoomConnectionCloseReason,
} from './metrics';
import { startPhysicalHeartbeat } from './physical-heartbeat';
import { decodeMessage, encodeMessage, type ProtocolMessage } from './protocol';
import { RoomWebSocket } from './room-websocket';

import type { IncomingMessage } from 'node:http';

const ROOM_REJECTED_CLOSE_CODE = 4004;
const ROOM_INTERRUPTED_CLOSE_CODE = 4005;
const MAX_AUTHORIZATION_BYPASS_ATTEMPTS = 2;
const SLOW_MESSAGE_SECONDS = 0.5;
const SLOW_MESSAGE_LOG_INTERVAL_MS = 10_000;

// Shared by all sessions, so that a stall that slows many sessions writes one
// record per interval.
let nextSlowMessageLogTime = 0;
let suppressedSlowMessages = 0;

function effectiveClientId( payload: SyncTokenPayload ): string {
	return payload.wp_client_id ?? payload.connection_id ?? '';
}

function toUint8Array( data: RawData ): Uint8Array {
	if ( Array.isArray( data ) ) {
		return new Uint8Array( Buffer.concat( data ) );
	}
	if ( data instanceof ArrayBuffer ) {
		return new Uint8Array( data );
	}
	return new Uint8Array( data.buffer, data.byteOffset, data.byteLength );
}

/** Log a message that blocked the event loop, at most once per interval. */
function logSlowMessage( details: Record< string, number | string > ): void {
	const now = performance.now();
	if ( now < nextSlowMessageLogTime ) {
		suppressedSlowMessages += 1;
		return;
	}
	nextSlowMessageLogTime = now + SLOW_MESSAGE_LOG_INTERVAL_MS;
	// eslint-disable-next-line no-console
	console.warn(
		JSON.stringify( {
			timestamp: new Date().toISOString(),
			level: 'warn',
			service: 'vip-rtc-websocket-server',
			event: 'slow_message',
			pid: process.pid,
			...details,
			suppressed: suppressedSlowMessages,
		} )
	);
	suppressedSlowMessages = 0;
}

/** Owns the authorized logical-room adapters carried by one physical socket. */
export class MultiplexSession {
	private readonly rooms = new Map< string, RoomWebSocket >();
	private readonly closedRooms = new Set< string >();
	private readonly expectedRoomCloses = new Map< RoomWebSocket, RoomConnectionCloseReason >();
	private authorizationBypassAttempts = 0;
	private peakRoomCount = 0;
	private started = false;

	public constructor(
		private readonly physical: WebSocket,
		private readonly request: IncomingMessage,
		private readonly initialGrant: SyncTokenPayload,
		private readonly jwtSecret: string
	) {}

	public start(): void {
		if ( this.started ) {
			return;
		}
		this.started = true;
		this.physical.on( 'message', this.handlePhysicalMessage );
		this.physical.once( 'close', this.handlePhysicalClose );
		startPhysicalHeartbeat( this.physical, {
			hasRooms: () => this.rooms.size > 0,
			onEmpty: () => {
				recordConnectionFailure( 'zero_room_timeout' );
				this.closePhysical( CONNECTION_TIMEOUT_CLOSE.code, CONNECTION_TIMEOUT_CLOSE.reason );
			},
			onUnresponsive: () => this.cleanupRooms(),
		} );
	}

	private readonly handlePhysicalMessage = ( data: RawData, isBinary: boolean ): void => {
		if ( this.physical.readyState !== WebSocket.OPEN ) {
			this.cleanupRooms();
			return;
		}
		if ( ! isBinary ) {
			this.closePhysical( 1002, 'Multiplex messages must be binary' );
			return;
		}

		const bytes = toUint8Array( data );
		let message;
		try {
			message = decodeMessage( bytes );
		} catch {
			this.closePhysical( 1002, 'Malformed multiplex message' );
			return;
		}

		// Dispatch runs the Yjs handler and the fan-out to the room synchronously,
		// so timing this one call covers all work for the message.
		const wasSubscribed = this.rooms.has( message.room );
		const connectionsBefore = docs.get( message.room )?.conns.size ?? 0;
		const startTime = performance.now();
		this.dispatchMessage( message );
		const durationSeconds = ( performance.now() - startTime ) / 1000;

		// Only label rooms that this session subscribed to. A room without a grant
		// is not a real room of that kind.
		const isSubscribed = wasSubscribed || this.rooms.has( message.room );
		const type = getMessageType( message );
		recordMessageDuration(
			type,
			isSubscribed ? getRoomLabels( message.room ) : UNKNOWN_ROOM_LABELS,
			durationSeconds
		);

		// The metric cannot name the room, so log slow messages with their room.
		if ( durationSeconds >= SLOW_MESSAGE_SECONDS ) {
			logSlowMessage( {
				room: message.room,
				type,
				bytes: bytes.byteLength,
				duration_ms: Math.round( durationSeconds * 1000 ),
				// A subscribe adds a connection and an unsubscribe removes one, so
				// report the larger count from before and after the message.
				room_connections: Math.max( connectionsBefore, docs.get( message.room )?.conns.size ?? 0 ),
			} );
		}
	};

	private dispatchMessage( message: ProtocolMessage ): void {
		switch ( message.type ) {
			case 'subscribe':
				this.subscribe( message.room, message.grant );
				return;
			case 'data': {
				const roomSocket = this.rooms.get( message.room );
				if ( ! roomSocket ) {
					if ( this.closedRooms.has( message.room ) ) {
						return;
					}
					this.rejectAuthorizationBypass( message.room );
					return;
				}
				roomSocket.emit( 'message', message.payload, true );
				return;
			}
			case 'unsubscribe':
				this.unsubscribe( message.room );
				return;
			case 'subscribed':
			case 'room_closed':
				this.closePhysical( 1002, 'Unexpected server multiplex message' );
				return;
			default: {
				const exhaustive: never = message;
				return exhaustive;
			}
		}
	}

	private readonly handlePhysicalClose = (): void => {
		recordPeakRoomsPerConnection( this.peakRoomCount );
		this.cleanupRooms();
	};

	private cleanupRooms(): void {
		for ( const roomSocket of Array.from( this.rooms.values() ) ) {
			this.closeRoom( roomSocket, 'physical_connection_close' );
		}
	}

	private closePhysical( code: number, reason: string ): void {
		this.cleanupRooms();
		this.physical.close( code, reason );
	}

	private readonly handlePhysicalSendError = (): void => {
		this.cleanupRooms();
		if ( this.physical.readyState === WebSocket.OPEN ) {
			this.physical.close( 1011, 'Shared transport send failed' );
		}
	};

	private sendPhysicalMessage(
		message: Extract< ProtocolMessage, { type: 'subscribed' | 'room_closed' | 'data' } >,
		callback?: ( error?: Error ) => void
	): boolean {
		let completed = false;
		let failed = false;
		const complete = ( error?: Error ): void => {
			if ( completed ) {
				return;
			}
			completed = true;
			if ( error ) {
				failed = true;
				this.handlePhysicalSendError();
			}
			callback?.( error );
		};

		try {
			this.physical.send( encodeMessage( message ), { binary: true }, complete );
		} catch ( error ) {
			if ( completed ) {
				throw error;
			}
			complete( error instanceof Error ? error : new Error( String( error ) ) );
		}

		return ! failed;
	}

	private subscribe( room: string, grant: string ): void {
		const existingRoomSocket = this.rooms.get( room );
		if ( existingRoomSocket ) {
			this.sendPhysicalMessage( { type: 'subscribed', room } );
			return;
		}
		let payload: SyncTokenPayload;
		let expired = false;
		try {
			payload = verifyTokenGrant( grant, this.jwtSecret );
		} catch ( error ) {
			if ( ! ( error instanceof TokenExpiredError ) ) {
				this.rejectRoom( room );
				return;
			}
			try {
				payload = verifyTokenGrantIgnoringExpiration( grant, this.jwtSecret );
				expired = true;
			} catch {
				this.rejectRoom( room );
				return;
			}
		}

		const matchesPhysicalIdentity =
			payload.user_id === this.initialGrant.user_id &&
			payload.blog_id === this.initialGrant.blog_id &&
			effectiveClientId( payload ) === effectiveClientId( this.initialGrant );
		if ( payload.room_name !== room || ! matchesPhysicalIdentity ) {
			this.rejectAuthorizationBypass( room );
			return;
		}
		if ( expired ) {
			recordRoomConnectionClose( 'grant_expired' );
			this.sendRoomClosed( room, ROOM_INTERRUPTED_CLOSE_CODE );
			return;
		}

		this.addRoom( payload.room_name );
	}

	private addRoom( room: string ): void {
		const roomLabels = getRoomLabels( room );
		const roomSocket = new RoomWebSocket( ( payload, callback ) => {
			const message = { type: 'data' as const, room, payload };
			// The server sends sync step 2 only in reply to a client's sync step 1.
			if ( getMessageType( message ) === 'sync_step2' ) {
				recordSyncReplyBytes( roomLabels, payload.byteLength );
			}
			this.sendPhysicalMessage( message, callback );
		} );
		this.rooms.set( room, roomSocket );
		this.peakRoomCount = Math.max( this.peakRoomCount, this.rooms.size );
		this.closedRooms.delete( room );
		roomSocket.once( 'close', () => {
			const closeReason = this.expectedRoomCloses.get( roomSocket ) ?? 'server_room_close';
			this.expectedRoomCloses.delete( roomSocket );
			if ( this.rooms.get( room ) === roomSocket ) {
				this.rooms.delete( room );
				this.closedRooms.add( room );
				recordRoomClose();
				recordRoomConnectionClose( closeReason );
				if ( closeReason === 'server_room_close' && this.physical.readyState === WebSocket.OPEN ) {
					this.sendRoomClosed( room, ROOM_INTERRUPTED_CLOSE_CODE );
				}
			}
		} );

		recordRoomOpen();
		if ( ! this.sendPhysicalMessage( { type: 'subscribed', room } ) ) {
			return;
		}
		setupWSConnection( roomSocket as unknown as WebSocket, this.request, { docName: room } );
	}

	private unsubscribe( room: string ): void {
		const roomSocket = this.rooms.get( room );
		if ( ! roomSocket ) {
			// A close can race with a room-scoped rejection or be repeated by the
			// client, so leaving an unknown room is intentionally idempotent.
			return;
		}
		this.closeRoom( roomSocket, 'client_unsubscribe' );
	}

	private closeRoom( roomSocket: RoomWebSocket, reason: RoomConnectionCloseReason ): void {
		this.expectedRoomCloses.set( roomSocket, reason );
		roomSocket.close();
	}

	private rejectAuthorizationBypass( room: string ): void {
		this.authorizationBypassAttempts += 1;
		this.rejectRoom( room );
		if ( this.authorizationBypassAttempts >= MAX_AUTHORIZATION_BYPASS_ATTEMPTS ) {
			this.closePhysical( 1008, 'Repeated room authorization failure' );
		}
	}

	private rejectRoom( room: string ): void {
		recordRoomConnectionClose( 'authorization_rejected' );
		this.sendRoomClosed( room, ROOM_REJECTED_CLOSE_CODE );
	}

	private sendRoomClosed( room: string, code: number ): void {
		this.sendPhysicalMessage( { type: 'room_closed', room, code } );
	}
}
