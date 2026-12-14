export const DEFAULT_CONNECTION_TIMEOUT = 4 * 60 * 60 * 1000; // 4 hours in ms
export const MAX_CONNECTION_TIMEOUT_JITTER = 0.25;
export const DEFAULT_PORT = 1234;
export const DEFAULT_HOST = 'localhost';
export const DEFAULT_MAX_CONNECTIONS = 1500;
export const DEFAULT_BUFFER_CONNECTIONS = 50;
export const DEFAULT_MAX_COLLABORATORS = 300;
export const DEFAULT_ROOM_WORKERS = 2;

function parseIntFromEnv( envValue: string | undefined, defaultValue: number ): number {
	const parsed = parseInt( envValue || '', 10 );
	return Number.isNaN( parsed ) ? defaultValue : parsed;
}

export const JWT_SECRET = process.env.VIP_RTC_WS_AUTH_SECRET ?? '';
export const MAX_CONNECTIONS = parseIntFromEnv(
	process.env.VIP_RTC_WS_MAX_CONNECTIONS,
	DEFAULT_MAX_CONNECTIONS
);
export const BUFFER_CONNECTIONS = parseIntFromEnv(
	process.env.VIP_RTC_WS_BUFFER_CONNECTIONS,
	DEFAULT_BUFFER_CONNECTIONS
);
export const MAX_COLLABORATORS = parseIntFromEnv(
	process.env.VIP_RTC_WS_MAX_COLLABORATORS,
	DEFAULT_MAX_COLLABORATORS
);
// Number of worker threads that hold rooms. With 0, the main thread holds all rooms.
export const ROOM_WORKERS = parseIntFromEnv(
	process.env.VIP_RTC_WS_ROOM_WORKERS,
	DEFAULT_ROOM_WORKERS
);

// A room worker is stalled when it has pending requests and has sent no reply for this long.
export const ROOM_WORKER_STALL_TIMEOUT =
	parseIntFromEnv( process.env.VIP_RTC_WS_ROOM_WORKER_STALL_SECONDS, 10 ) * 1000;

// A room worker that fails or stalls is replaced. When one worker needs more
// than this many replacements within the window, the process stops.
export const MAX_ROOM_WORKER_RESTARTS = 5;
export const ROOM_WORKER_RESTART_WINDOW = 60 * 60 * 1000;

// Heap limit of each room worker in MB. A worker that reaches it fails alone and
// is replaced. With 0, a worker has the same limit as the main thread.
// The limit does not apply when Node starts with --max-old-space-size. See the
// required operator work in `createWorkerRoomBackend()`.
export const ROOM_WORKER_MAX_HEAP_MB = parseIntFromEnv(
	process.env.VIP_RTC_WS_ROOM_WORKER_MAX_HEAP_MB,
	512
);

// Payload bytes that can wait for one room worker before the main thread stops
// reading from the sockets that send to it.
export const ROOM_WORKER_MAX_PENDING_BYTES =
	parseIntFromEnv( process.env.VIP_RTC_WS_ROOM_WORKER_MAX_PENDING_MB, 32 ) * 1024 * 1024;

// Time that open connections get to close after a shutdown signal.
export const SHUTDOWN_TIMEOUT =
	parseIntFromEnv( process.env.VIP_RTC_WS_SHUTDOWN_TIMEOUT_SECONDS, 5 ) * 1000;

export const CONNECTION_TIMEOUT_CLOSE = {
	code: 4001,
	reason: 'Connection timed out. Reconnect.',
} as const;

export const WEBSOCKET_CLOSE_CODES: Map< number, string > = new Map( [
	[ CONNECTION_TIMEOUT_CLOSE.code, CONNECTION_TIMEOUT_CLOSE.reason ],
	[ 4002, 'Server connection limit reached. Please try again later.' ],
	[ 4003, 'Collaborator limit reached for this environment. Please try again later.' ],
	[ 4004, 'Room subscription rejected.' ],
	[ 4005, 'Room connection interrupted. Reconnect.' ],
] );
