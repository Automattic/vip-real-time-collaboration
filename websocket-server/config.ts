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

function parseFloatFromEnv( envValue: string | undefined, defaultValue: number ): number {
	const parsed = parseFloat( envValue || '' );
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

// A document above this size in MB is reset when a reset can make it smaller.
// The size is that of the full document as a client receives it when it joins.
// With 0, the server measures documents but resets none. See `document-reset.ts`.
// A fraction is valid, so that a test environment can use a small limit.
export const MAX_DOCUMENT_BYTES = Math.round(
	Math.max( 0, parseFloatFromEnv( process.env.VIP_RTC_WS_MAX_DOCUMENT_MB, 0 ) ) * 1024 * 1024
);

// A reset removes the edit history of a document and keeps its content. A
// document is reset only when it is at least this many times the size of its
// clean copy, so that a post with much content is not reset for no gain.
export const DOCUMENT_RESET_MIN_RATIO = 2;

// After the server checks a large document, it does not check the same room
// again for this long. A check makes a clean copy of the document, which is
// slow. The pause also lets people work between two resets of one room.
export const DOCUMENT_RESET_COOLDOWN =
	parseIntFromEnv( process.env.VIP_RTC_WS_DOCUMENT_RESET_COOLDOWN_SECONDS, 600 ) * 1000;

// After a reset, the server keeps the clean document in memory for this long,
// until the first tab joins the room again. After that time, a tab that
// reloads starts from the last saved version of the post.
export const DOCUMENT_RESET_HOLD_TIME =
	parseIntFromEnv( process.env.VIP_RTC_WS_DOCUMENT_RESET_HOLD_SECONDS, 1800 ) * 1000;

// The server measures a document each time it has applied this many bytes of
// updates to it. A measurement encodes the full document, so it must be rare.
// With a limit below 1 MB, the interval is a quarter of the limit, so that a
// document cannot grow far past a small limit before it is measured.
export const DOCUMENT_MEASURE_INTERVAL_BYTES =
	MAX_DOCUMENT_BYTES > 0 ? Math.min( 256 * 1024, Math.ceil( MAX_DOCUMENT_BYTES / 4 ) ) : 256 * 1024;

// Time that open connections get to close after a shutdown signal.
export const SHUTDOWN_TIMEOUT =
	parseIntFromEnv( process.env.VIP_RTC_WS_SHUTDOWN_TIMEOUT_SECONDS, 5 ) * 1000;

export const CONNECTION_TIMEOUT_CLOSE = {
	code: 4001,
	reason: 'Connection timed out. Reconnect.',
} as const;

// Sent in `room_closed` when the server resets the document of a room. The
// client must not join the room again until the page is reloaded.
export const DOCUMENT_RESET_CLOSE_CODE = 4007;

export const WEBSOCKET_CLOSE_CODES: Map< number, string > = new Map( [
	[ CONNECTION_TIMEOUT_CLOSE.code, CONNECTION_TIMEOUT_CLOSE.reason ],
	[ 4002, 'Server connection limit reached. Please try again later.' ],
	[ 4003, 'Collaborator limit reached for this environment. Please try again later.' ],
	[ 4004, 'Room subscription rejected.' ],
	[ 4005, 'Room connection interrupted. Reconnect.' ],
	// 4006 is used by the client when it rejects a multiplex message.
	[ DOCUMENT_RESET_CLOSE_CODE, 'Document was reset. Reload the page.' ],
] );
