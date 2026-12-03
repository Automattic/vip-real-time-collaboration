import {
	DEFAULT_CONNECTION_TIMEOUT,
	DEFAULT_HOST,
	DEFAULT_PORT,
	JWT_SECRET,
	ROOM_WORKERS,
	SHUTDOWN_TIMEOUT,
} from './config';
import { logServerError } from './error-logging';
import { createMetricsServer, recordDocRotation, startMetricsMaintenanceLoop } from './metrics';
import { setRotationReporter } from './post-room';
import { closeRtcServer, createRtcServer } from './server';
import { createWorkerRoomBackend } from './worker-room-backend';

// Observe fatal errors without keeping a process with an uncaught exception alive.
// With Node's default rejection policy, this also observes unhandled rejections.
process.on( 'uncaughtExceptionMonitor', ( error, origin ) => {
	logServerError( 'fatal', origin, error );
} );

if ( ! JWT_SECRET ) {
	// eslint-disable-next-line no-console
	console.error( 'VIP_RTC_WS_AUTH_SECRET environment variable is not set' );
	process.exit( 1 );
}

const host = process.env.HOST || DEFAULT_HOST;
const port = parseInt( process.env.PORT || '', 10 ) || DEFAULT_PORT;
const connectionTimeout =
	parseInt( process.env.CONNECTION_TIMEOUT || '', 10 ) || DEFAULT_CONNECTION_TIMEOUT;
// Without workers, rooms run in this thread and report rotations directly.
setRotationReporter( recordDocRotation );
const roomBackend = ROOM_WORKERS > 0 ? createWorkerRoomBackend( ROOM_WORKERS ) : undefined;
const { server, wss } = createRtcServer( { connectionTimeout, roomBackend } );

server.listen( port, host, (): void => {
	// eslint-disable-next-line no-console
	console.log(
		`WebSocket server running at ws://${ host }:${ port } with ${ ROOM_WORKERS } room workers`
	);
} );

// A deploy stops the process with SIGTERM. Tell each client to reconnect before the process exits.
let shuttingDown = false;
function shutDown( signal: NodeJS.Signals ): void {
	if ( shuttingDown ) {
		return;
	}
	shuttingDown = true;
	// eslint-disable-next-line no-console
	console.log( `${ signal } received. Closing ${ wss.clients.size } connections.` );
	void closeRtcServer( { server, wss }, SHUTDOWN_TIMEOUT, roomBackend ).then( () =>
		process.exit( 0 )
	);
}
process.on( 'SIGTERM', shutDown );
process.on( 'SIGINT', shutDown );

if ( process.env.METRICS_PORT ) {
	const metricsPort = parseInt( process.env.METRICS_PORT, 10 );
	const metricsServer = createMetricsServer();

	metricsServer.listen( metricsPort, host, (): void => {
		// eslint-disable-next-line no-console
		console.log( `WebSocket metrics server running at http://${ host }:${ metricsPort }` );
		startMetricsMaintenanceLoop( wss );
	} );
}
