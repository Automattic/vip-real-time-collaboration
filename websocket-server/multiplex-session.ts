import { TokenExpiredError } from 'jsonwebtoken';
import { WebSocket, type RawData } from 'ws';

import {
	verifyTokenGrant,
	verifyTokenGrantIgnoringExpiration,
	type SyncTokenPayload,
} from './auth';
import { CONNECTION_TIMEOUT_CLOSE, DOCUMENT_RESET_CLOSE_CODE } from './config';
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
	type MessageType,
	type RoomConnectionCloseReason,
	type RoomLabels,
} from './metrics';
import { startPhysicalHeartbeat } from './physical-heartbeat';
import { decodeMessage, encodeMessage, type ProtocolMessage } from './protocol';
import {
	localRoomBackend,
	type RoomBackend,
	type RoomConnection,
	type RoomWorkCallback,
	type RoomWorkResult,
} from './room-backend';
import { recordRoomJoin, recordRoomLeave, wasInRoomBeforeReset } from './room-visitors';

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

/** Returns a function that records the duration of one message and logs the message when it was slow. */
function createMessageRecorder(
	type: MessageType,
	room: string,
	byteLength: number,
	roomLabels: RoomLabels
): ( durationSeconds: number, roomConnections: number ) => void {
	return ( durationSeconds, roomConnections ) => {
		recordMessageDuration( type, roomLabels, durationSeconds );

		// The metric cannot name the room, so log slow messages with their room.
		if ( durationSeconds >= SLOW_MESSAGE_SECONDS ) {
			logSlowMessage( {
				room,
				type,
				bytes: byteLength,
				duration_ms: Math.round( durationSeconds * 1000 ),
				room_connections: roomConnections,
			} );
		}
	};
}

/** Owns the authorized logical-room adapters carried by one physical socket. */
export class MultiplexSession {
	private readonly rooms = new Map< string, RoomConnection >();
	private readonly closedRooms = new Set< string >();
	private readonly expectedRoomCloses = new Map< RoomConnection, RoomConnectionCloseReason >();
	private authorizationBypassAttempts = 0;
	private peakRoomCount = 0;
	private pauseCount = 0;
	private started = false;

	public constructor(
		private readonly physical: WebSocket,
		private readonly initialGrant: SyncTokenPayload,
		private readonly jwtSecret: string,
		private readonly backend: RoomBackend = localRoomBackend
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

		// A local backend runs the Yjs handler and the fan-out to the room before
		// dispatch returns, so the dispatch time covers all work for the message.
		// A worker backend reports the room work later, and that time is added.
		const wasSubscribed = this.rooms.has( message.room );
		const roomWork: { result?: RoomWorkResult; onDone?: RoomWorkCallback } = {};
		const startTime = performance.now();
		const startedRoomWork = this.dispatchMessage( message, result => {
			if ( roomWork.onDone ) {
				roomWork.onDone( result );
			} else {
				roomWork.result = result;
			}
		} );
		const dispatchSeconds = ( performance.now() - startTime ) / 1000;

		// Only label rooms that this session subscribed to. A room without a grant
		// is not a real room of that kind.
		const isSubscribed = wasSubscribed || this.rooms.has( message.room );
		const record = createMessageRecorder(
			getMessageType( message ),
			message.room,
			bytes.byteLength,
			isSubscribed ? getRoomLabels( message.room ) : UNKNOWN_ROOM_LABELS
		);

		if ( roomWork.result ) {
			record( dispatchSeconds, roomWork.result.roomConnections );
		} else if ( startedRoomWork ) {
			// A worker backend keeps this callback until the worker replies. It must
			// not refer to `bytes` or `message`, or the frame would stay in memory.
			roomWork.onDone = result =>
				record( dispatchSeconds + result.durationSeconds, result.roomConnections );
		} else {
			record( dispatchSeconds, 0 );
		}
	};

	/** Returns true when the message started work in a room, which reports to `onDone`. */
	private dispatchMessage( message: ProtocolMessage, onDone: RoomWorkCallback ): boolean {
		switch ( message.type ) {
			case 'subscribe':
				return this.subscribe( message.room, message.grant, onDone );
			case 'data': {
				const roomConnection = this.rooms.get( message.room );
				if ( ! roomConnection ) {
					if ( this.closedRooms.has( message.room ) ) {
						return false;
					}
					this.rejectAuthorizationBypass( message.room );
					return false;
				}
				roomConnection.receive( message.payload, onDone );
				return true;
			}
			case 'unsubscribe':
				return this.unsubscribe( message.room, onDone );
			case 'subscribed':
			case 'room_closed':
				this.closePhysical( 1002, 'Unexpected server multiplex message' );
				return false;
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
		for ( const roomConnection of Array.from( this.rooms.values() ) ) {
			this.closeRoom( roomConnection, 'physical_connection_close' );
		}
	}

	private closePhysical( code: number, reason: string ): void {
		this.cleanupRooms();
		this.physical.close( code, reason );
	}

	// Rooms of this socket can belong to different workers. Reading stops while
	// any of them asks for a pause.
	private readonly pausePhysical = (): void => {
		this.pauseCount += 1;
		if ( this.pauseCount === 1 && this.physical.readyState === WebSocket.OPEN ) {
			this.physical.pause();
		}
	};

	private readonly resumePhysical = (): void => {
		this.pauseCount -= 1;
		if ( this.pauseCount === 0 && this.physical.readyState === WebSocket.OPEN ) {
			this.physical.resume();
		}
	};

	private readonly handlePhysicalSendError = (): void => {
		this.cleanupRooms();
		if ( this.physical.readyState === WebSocket.OPEN ) {
			this.physical.close( 1011, 'Shared transport send failed' );
		}
	};

	private sendPhysicalMessage(
		message: Extract< ProtocolMessage, { type: 'subscribed' | 'room_closed' } >
	): boolean {
		return this.sendPhysical( () => encodeMessage( message ) );
	}

	/** Send one frame. `getData` runs inside the error handling, so a failed encode closes the socket. */
	private sendPhysical( getData: () => Uint8Array, callback?: ( error?: Error ) => void ): boolean {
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
			this.physical.send( getData(), { binary: true }, complete );
		} catch ( error ) {
			if ( completed ) {
				throw error;
			}
			complete( error instanceof Error ? error : new Error( String( error ) ) );
		}

		return ! failed;
	}

	private subscribe( room: string, grant: string, onDone: RoomWorkCallback ): boolean {
		if ( this.rooms.has( room ) ) {
			this.sendPhysicalMessage( { type: 'subscribed', room } );
			return false;
		}
		let payload: SyncTokenPayload;
		let expired = false;
		try {
			payload = verifyTokenGrant( grant, this.jwtSecret );
		} catch ( error ) {
			if ( ! ( error instanceof TokenExpiredError ) ) {
				this.rejectRoom( room );
				return false;
			}
			try {
				payload = verifyTokenGrantIgnoringExpiration( grant, this.jwtSecret );
				expired = true;
			} catch {
				this.rejectRoom( room );
				return false;
			}
		}

		const matchesPhysicalIdentity =
			payload.user_id === this.initialGrant.user_id &&
			payload.blog_id === this.initialGrant.blog_id &&
			effectiveClientId( payload ) === effectiveClientId( this.initialGrant );
		if ( payload.room_name !== room || ! matchesPhysicalIdentity ) {
			this.rejectAuthorizationBypass( room );
			return false;
		}
		if ( expired ) {
			recordRoomConnectionClose( 'grant_expired' );
			this.sendRoomClosed( room, ROOM_INTERRUPTED_CLOSE_CODE );
			return false;
		}

		// This page load holds the document from before a reset of the room. It
		// gets the same close as the tabs that were connected at the reset, so
		// that it also asks the person to reload. See `room-visitors.ts`.
		const clientId = effectiveClientId( payload );
		if ( wasInRoomBeforeReset( room, clientId ) ) {
			recordRoomConnectionClose( 'document_reset' );
			this.sendRoomClosed( room, DOCUMENT_RESET_CLOSE_CODE );
			return false;
		}

		return this.addRoom( payload.room_name, clientId, onDone );
	}

	private addRoom( room: string, clientId: string, onDone: RoomWorkCallback ): boolean {
		const roomLabels = getRoomLabels( room );
		const roomConnection = this.backend.createConnection( room, {
			// The backend built the frame. A fan-out shares one frame between the sessions of a room.
			send: ( frame, callback ) => {
				if ( frame.syncReplyBytes !== undefined ) {
					recordSyncReplyBytes( roomLabels, frame.syncReplyBytes );
				}
				this.sendPhysical( () => frame.data, callback );
			},
			pause: this.pausePhysical,
			resume: this.resumePhysical,
			onClose: roomCloseReason => {
				const serverCloseReason: RoomConnectionCloseReason =
					roomCloseReason === 'document_reset' ? 'document_reset' : 'server_room_close';
				const closeReason = this.expectedRoomCloses.get( roomConnection ) ?? serverCloseReason;
				this.expectedRoomCloses.delete( roomConnection );
				if ( this.rooms.get( room ) === roomConnection ) {
					this.rooms.delete( room );
					this.closedRooms.add( room );
					recordRoomClose();
					recordRoomConnectionClose( closeReason );
					recordRoomLeave( room, clientId, closeReason === 'document_reset' );
					if ( this.physical.readyState !== WebSocket.OPEN ) {
						return;
					}
					if ( closeReason === 'document_reset' ) {
						// The client must not join again until its page is reloaded.
						this.sendRoomClosed( room, DOCUMENT_RESET_CLOSE_CODE );
					} else if ( closeReason === 'server_room_close' ) {
						this.sendRoomClosed( room, ROOM_INTERRUPTED_CLOSE_CODE );
					}
				}
			},
		} );
		this.rooms.set( room, roomConnection );
		recordRoomJoin( room, clientId );
		this.peakRoomCount = Math.max( this.peakRoomCount, this.rooms.size );
		this.closedRooms.delete( room );

		recordRoomOpen();
		if ( ! this.sendPhysicalMessage( { type: 'subscribed', room } ) ) {
			return false;
		}
		roomConnection.open( onDone );
		return true;
	}

	private unsubscribe( room: string, onDone: RoomWorkCallback ): boolean {
		const roomConnection = this.rooms.get( room );
		if ( ! roomConnection ) {
			// A close can race with a room-scoped rejection or be repeated by the
			// client, so leaving an unknown room is intentionally idempotent.
			return false;
		}
		this.closeRoom( roomConnection, 'client_unsubscribe', onDone );
		return true;
	}

	private closeRoom(
		roomConnection: RoomConnection,
		reason: RoomConnectionCloseReason,
		onDone?: RoomWorkCallback
	): void {
		this.expectedRoomCloses.set( roomConnection, reason );
		roomConnection.close( onDone );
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
