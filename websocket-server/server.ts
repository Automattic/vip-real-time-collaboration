import { setPersistence } from '@y/websocket-server/utils';
import http from 'node:http';
import { WebSocketServer } from 'ws';

import { isRequestAuthenticated } from './auth';
import {
	CONNECTION_TIMEOUT_CLOSE,
	JWT_SECRET,
	MAX_CONNECTION_TIMEOUT_JITTER,
	WEBSOCKET_CLOSE_CODES,
} from './config';
import { shouldAllowCollaborator, shouldAllowConnection } from './connection-limits';
import { monitorServerErrors } from './error-logging';
import {
	recordConnectionClose,
	recordConnectionFailure,
	recordConnectionOpen,
	recordDocumentSize,
	recordMessage,
} from './metrics';
import { MultiplexSession } from './multiplex-session';
import { NoopPersistenceProvider } from './noop-persistence-provider';
import { MULTIPLEX_SUBPROTOCOL } from './protocol';
import { setDocumentSizeListener } from './room-backend';
import './types';
import { getRequestPathname } from './utils';

import type { RoomBackend } from './room-backend';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';

export interface RtcServer {
	server: Server;
	wss: WebSocketServer;
}

interface RtcServerOptions {
	connectionTimeout: number;
	/** Holds the rooms. The default holds them in the calling thread. */
	roomBackend?: RoomBackend;
}

function requestedProtocols( request: IncomingMessage ): string[] {
	const header = request.headers[ 'sec-websocket-protocol' ];
	if ( ! header ) {
		return [];
	}
	return ( Array.isArray( header ) ? header.join( ',' ) : header )
		.split( ',' )
		.map( protocol => protocol.trim() )
		.filter( Boolean );
}

function rejectHttpUpgrade( socket: Duplex, status: '400 Bad Request' | '401 Unauthorized' ): void {
	socket.once( 'finish', () => socket.destroy() );
	socket.end( `HTTP/1.1 ${ status }\r\nConnection: close\r\n\r\n` );
}

export function createRtcServer( options: RtcServerOptions ): RtcServer {
	const wss = new WebSocketServer( {
		noServer: true,
		handleProtocols: protocols =>
			protocols.has( MULTIPLEX_SUBPROTOCOL ) ? MULTIPLEX_SUBPROTOCOL : false,
	} );
	const server = http.createServer( ( request, response ) => {
		const pathname = getRequestPathname( request );
		// The platform sends connections only to a ready server. Liveness uses `/health`.
		if ( pathname === '/ready' && options.roomBackend?.isReady?.() === false ) {
			response.writeHead( 503, { 'Content-Type': 'text/plain' } );
			response.end( 'Room workers are starting' );
			return;
		}
		if ( [ '/cache-healthcheck', '/health', '/ready' ].includes( pathname ) ) {
			response.writeHead( 200, { 'Content-Type': 'text/plain' } );
			response.end( 'OK' );
			return;
		}
		response.writeHead( 404, { 'Content-Type': 'text/plain' } );
		response.end( 'Not Found' );
	} );

	monitorServerErrors( server, 'http' );
	setPersistence( new NoopPersistenceProvider() );
	// Without a room backend, this thread holds the rooms and measures their
	// documents. A worker backend records the measurements of its workers itself.
	if ( ! options.roomBackend ) {
		setDocumentSizeListener( recordDocumentSize );
	}

	server.on( 'upgrade', ( request: IncomingMessage, socket: Duplex, head: Buffer ): void => {
		const protocols = requestedProtocols( request );
		if ( ! protocols.includes( MULTIPLEX_SUBPROTOCOL ) ) {
			recordConnectionFailure( 'unsupported_subprotocol' );
			rejectHttpUpgrade( socket, '400 Bad Request' );
			return;
		}

		const authResult = isRequestAuthenticated( request, JWT_SECRET );
		if ( authResult.authenticated === false ) {
			recordConnectionFailure( authResult.reason );
			rejectHttpUpgrade( socket, '401 Unauthorized' );
			return;
		}

		const initialGrant = authResult.grant;
		if ( getRequestPathname( request ) !== '/_ws/vip-rtc' ) {
			recordConnectionFailure( 'invalid_multiplex_path' );
			rejectHttpUpgrade( socket, '400 Bad Request' );
			return;
		}

		const wpClientId = initialGrant.wp_client_id ?? initialGrant.connection_id ?? null;
		const userId = initialGrant.user_id;

		wss.handleUpgrade( request, socket, head, ( ws: WebSocket ): void => {
			// `ws` closes invalid connections itself, but its error event must have
			// a listener so one malformed frame cannot become an uncaught process error.
			ws.on( 'error', () => undefined );

			if ( ! shouldAllowCollaborator( wss, userId ) ) {
				recordConnectionFailure( 'collaborator_limit_exceeded' );
				ws.close( 4003, WEBSOCKET_CLOSE_CODES.get( 4003 ) );
				return;
			}
			if ( ! shouldAllowConnection( wss, wpClientId ) ) {
				recordConnectionFailure( 'connection_limit_exceeded' );
				ws.close( 4002, WEBSOCKET_CLOSE_CODES.get( 4002 ) );
				return;
			}

			const connectionStartTime = Date.now();
			ws.wpClientId = wpClientId ?? undefined;
			ws.userId = userId;
			ws.on( 'message', ( data, isBinary ) => {
				recordMessage( data, isBinary );
			} );

			new MultiplexSession( ws, initialGrant, JWT_SECRET, options.roomBackend ).start();

			recordConnectionOpen( wss, { wpClientId } );
			// Close each connection a random amount early, so clients do not all reconnect at once.
			const timeout = setTimeout(
				() => {
					ws.close( CONNECTION_TIMEOUT_CLOSE.code, CONNECTION_TIMEOUT_CLOSE.reason );
				},
				options.connectionTimeout * ( 1 - Math.random() * MAX_CONNECTION_TIMEOUT_JITTER )
			);
			ws.on( 'close', code => {
				clearTimeout( timeout );
				recordConnectionClose( wss, { code, connectionStartTime, wpClientId } );
			} );
		} );
	} );

	return { server, wss };
}

/**
 * Stop accepting connections and tell each client to reconnect. A client that
 * receives the close frame reconnects at once. Without it, the client must first
 * detect that its socket is dead.
 *
 * Before the sockets close, the room backend finishes the work it already has,
 * so that an edit it received still reaches the other clients of the room.
 *
 * Resolves when all connections are closed. Each of the two steps takes at most
 * `timeout` milliseconds. Connections that are still open then are destroyed.
 */
export async function closeRtcServer(
	{ server, wss }: RtcServer,
	timeout: number,
	roomBackend?: RoomBackend
): Promise< void > {
	server.close();

	const clients = Array.from( wss.clients );
	for ( const client of clients ) {
		if ( client.readyState === client.OPEN ) {
			client.pause();
		}
	}
	await roomBackend?.drain?.( timeout );

	await new Promise< void >( resolve => {
		let openCount = clients.length;
		if ( openCount === 0 ) {
			resolve();
			return;
		}
		const timer = setTimeout( () => {
			for ( const client of clients ) {
				client.terminate();
			}
		}, timeout );
		for ( const client of clients ) {
			if ( client.readyState === client.CLOSED ) {
				openCount -= 1;
				continue;
			}
			client.once( 'close', () => {
				openCount -= 1;
				if ( openCount === 0 ) {
					clearTimeout( timer );
					resolve();
				}
			} );
			// A paused socket does not read the client's close frame.
			if ( client.isPaused ) {
				client.resume();
			}
			client.close( CONNECTION_TIMEOUT_CLOSE.code, CONNECTION_TIMEOUT_CLOSE.reason );
		}
		if ( openCount === 0 ) {
			clearTimeout( timer );
			resolve();
		}
	} );
}
