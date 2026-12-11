/**
 * Document resets: a last resort for documents that grew too large.
 *
 * The problem. A Yjs document keeps a small record of each edit, also of text
 * that was later deleted. A document that is edited for days or weeks can
 * become many times larger than its content. Each client that joins receives
 * the full document, and the server must encode it each time.
 *
 * What a reset does. It has three steps, and the thread that holds the room
 * does all of them:
 *
 * 1. Close. The server closes each connection of the room with code 4007. A
 *    tab that receives 4007 stops syncing and asks the person to reload the
 *    page. The tab keeps its document as it was, so the person can still copy
 *    the text.
 * 2. Clean. The server replaces each value at the top level of the document
 *    with a new copy of that value. Yjs then drops the edit records inside the
 *    old values. See `cleanDocument`.
 * 3. Hold. The server keeps the clean document in memory for a time. The
 *    first tab that joins the room again gets it, with each edit that reached
 *    the server before the reset. See `applyHeldDocument`.
 *
 * Why the clean document is not a new document. A tab that reloads starts
 * from the copy that WordPress saved, and that copy is the large document. A
 * new Yjs document and the large document do not merge safely: one of the two
 * replaces the other, and the large one can win. The clean document is the
 * large document with one more edit, so the copy from WordPress merges into it
 * and adds nothing. No part of the system has to keep old copies out. The next
 * save of the post writes the clean document to WordPress.
 *
 * When a reset occurs. All three conditions must be true:
 *
 * 1. The encoded document is larger than the limit.
 * 2. The server did not check this room during the cooldown time.
 * 3. The encoded document is at least `minRatio` times the size of its clean
 *    copy. A post with much content is thus not reset, because a reset would
 *    not make it smaller.
 *
 * Collection rooms are not measured. The server writes those documents itself
 * and they stay small. See `collection-room.ts`.
 */

import * as Y from 'yjs';

export interface DocumentSizeLimits {
	/** Encoded size above which a document can be reset. With 0, no document is reset. */
	maxBytes: number;
	/** Smallest ratio of encoded size to clean size at which a document is reset. */
	minRatio: number;
	/** Milliseconds after a check of a large document in which the same room is not checked again. */
	cooldown: number;
	/** Bytes of applied updates between two measurements of one document. */
	measureIntervalBytes: number;
	/** Milliseconds for which the server keeps the clean document of a room that it reset. */
	holdTime: number;
}

/** One measurement of a document. `reset` is true when the measurement caused a reset. */
export interface DocumentSizeEvent {
	room: string;
	/** Size of the full document as a joining client receives it. */
	bytes: number;
	/** Size of the clean copy, or null when the server did not make one. */
	cleanBytes: number | null;
	reset: boolean;
	/** Connections of the room at the time of the measurement. */
	connections: number;
}

// Yjs uses the client ID to order competing writes to one map key, and the
// highest ID wins. Tabs use random IDs below 2^32. The time is above 2^32 and
// gives a higher ID to each later clean copy, so the values of a clean copy
// replace the values that a tab or an earlier clean copy wrote.
let lastCleanClientId = 0;

function contentOf( doc: Y.Doc ): string {
	return JSON.stringify(
		Array.from( doc.share.keys(), name => [ name, doc.getMap( name ).toJSON() ] )
	);
}

/**
 * Make a clean copy of a document: the same Yjs document, with one more edit
 * that replaces each value at the top level with a new copy of that value.
 *
 * Gutenberg keeps all data in maps at the top level of the document. A value
 * in such a map can be a Yjs type, for example the list of blocks. The edit
 * records of a block are inside that list. When the list is replaced, Yjs
 * deletes the old list, and it keeps only a short record of a deleted range
 * in place of all the records inside.
 *
 * Returns the encoded clean copy. Returns null when the document has an
 * unknown shape or when the copy does not have the same content, so that the
 * server never replaces a document that it cannot copy correctly.
 */
export function cleanDocument( doc: Y.Doc ): Uint8Array | null {
	const copy = new Y.Doc();
	try {
		Y.applyUpdate( copy, Y.encodeStateAsUpdate( doc ) );

		// The server does not know the type of a top-level entry until it reads
		// it as one. An entry that holds list items is not a map.
		for ( const type of copy.share.values() ) {
			if ( type._start !== null ) {
				return null;
			}
		}

		const content = contentOf( copy );
		lastCleanClientId = Math.max( Date.now(), lastCleanClientId + 1 );
		copy.clientID = lastCleanClientId;
		copy.transact( () => {
			for ( const name of copy.share.keys() ) {
				const map = copy.getMap( name );
				for ( const [ key, value ] of Array.from( map.entries() ) ) {
					if ( value instanceof Y.AbstractType ) {
						map.set( key, value.clone() );
					}
				}
			}
		} );

		if ( contentOf( copy ) !== content ) {
			return null;
		}

		return Y.encodeStateAsUpdate( copy );
	} catch {
		// A document that cannot be read or copied has an unknown shape.
		return null;
	} finally {
		copy.destroy();
	}
}

// The clean document of each room that was reset, until a tab joins the room
// again or the hold time ends. A room worker holds its own copy, which is
// correct because one worker holds a room for all of its connections.
const heldDocuments = new Map< string, { update: Uint8Array; timer: NodeJS.Timeout } >();

function holdDocument( room: string, update: Uint8Array, holdTime: number ): void {
	clearTimeout( heldDocuments.get( room )?.timer );
	const timer = setTimeout( () => {
		heldDocuments.delete( room );
	}, holdTime );
	// The timer must not keep the process alive at shutdown.
	timer.unref();
	heldDocuments.set( room, { update, timer } );
}

/**
 * Give the clean document of a room to the new, empty document of that room.
 * The caller must do this before a client syncs with the document. The client
 * then sends only what the clean document does not have.
 *
 * The server holds the clean document for one use. After that, the tabs in
 * the room hold it, as they do for each other document.
 */
export function applyHeldDocument( room: string, doc: Y.Doc ): void {
	const held = heldDocuments.get( room );
	if ( ! held ) {
		return;
	}

	clearTimeout( held.timer );
	heldDocuments.delete( room );
	Y.applyUpdate( doc, held.update );
}

// The time of the last check of each large document, by room. See
// `heldDocuments` for why a room worker can hold its own copy.
const lastCheckTimes = new Map< string, number >();

function isCoolingDown( room: string, cooldown: number, now: number ): boolean {
	const lastCheck = lastCheckTimes.get( room );
	return lastCheck !== undefined && now - lastCheck < cooldown;
}

function recordCheckTime( room: string, cooldown: number, now: number ): void {
	for ( const [ otherRoom, time ] of lastCheckTimes ) {
		if ( now - time >= cooldown ) {
			lastCheckTimes.delete( otherRoom );
		}
	}
	lastCheckTimes.set( room, now );
}

/** Forget the check times and the held documents. For tests. */
export function clearDocumentResetState(): void {
	lastCheckTimes.clear();
	for ( const { timer } of heldDocuments.values() ) {
		clearTimeout( timer );
	}
	heldDocuments.clear();
}

/**
 * Measure a document as it receives updates.
 *
 * `onMeasure` gets each measurement. When it gets one with `reset: true`, this
 * module already holds the clean document. The caller must close each
 * connection of the room and destroy the document.
 */
export function watchDocumentSize(
	doc: Y.Doc,
	room: string,
	limits: DocumentSizeLimits,
	getConnectionCount: () => number,
	onMeasure: ( event: DocumentSizeEvent ) => void
): void {
	let unmeasuredBytes = 0;
	let stopped = false;

	doc.on( 'update', ( update: Uint8Array ) => {
		if ( stopped ) {
			return;
		}
		unmeasuredBytes += update.byteLength;
		if ( unmeasuredBytes < limits.measureIntervalBytes ) {
			return;
		}
		unmeasuredBytes = 0;

		const event: DocumentSizeEvent = {
			room,
			bytes: Y.encodeStateAsUpdate( doc ).byteLength,
			cleanBytes: null,
			reset: false,
			connections: getConnectionCount(),
		};
		const now = Date.now();
		const isOverLimit = limits.maxBytes > 0 && event.bytes >= limits.maxBytes;

		// A clean copy costs about as much as a reset, so the server makes one
		// only for a large document, and only one time per cooldown.
		if ( isOverLimit && ! isCoolingDown( room, limits.cooldown, now ) ) {
			recordCheckTime( room, limits.cooldown, now );
			const cleanUpdate = cleanDocument( doc );

			if ( cleanUpdate ) {
				event.cleanBytes = cleanUpdate.byteLength;
			}

			if ( cleanUpdate && event.bytes >= cleanUpdate.byteLength * limits.minRatio ) {
				event.reset = true;
				stopped = true;
				holdDocument( room, cleanUpdate, limits.holdTime );
			}
		}

		onMeasure( event );
	} );
}
