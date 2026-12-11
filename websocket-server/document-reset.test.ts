import './test-env';

import { docs, setPersistence } from '@y/websocket-server/utils';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as Y from 'yjs';

import {
	applyHeldDocument,
	cleanDocument,
	clearDocumentResetState,
	watchDocumentSize,
	type DocumentSizeEvent,
	type DocumentSizeLimits,
} from './document-reset';
import { NoopPersistenceProvider } from './noop-persistence-provider';
import {
	localRoomBackend,
	setDocumentSizeLimits,
	setDocumentSizeListener,
	type RoomCloseReason,
	type RoomConnection,
	type RoomFrame,
} from './room-backend';

const KB = 1024;
const LIMITS: DocumentSizeLimits = {
	maxBytes: 64 * KB,
	minRatio: 2,
	cooldown: 60_000,
	measureIntervalBytes: 8 * KB,
	holdTime: 120_000,
};

/** Write a post in the shape that Gutenberg uses: text values in a top-level map. */
function writePost( doc: Y.Doc, paragraphs = 10, paragraphLength = 200 ): void {
	const map = doc.getMap( 'document' );
	doc.transact( () => {
		for ( let index = 0; index < paragraphs; index += 1 ) {
			map.set( `paragraph-${ index }`, new Y.Text( 'x'.repeat( paragraphLength ) ) );
		}
	} );
}

/**
 * Edit a post many times without a change to its length. Each edit inserts
 * two characters and deletes two others, which leaves a record in the document.
 */
function addHistory( doc: Y.Doc, edits: number ): void {
	const texts = Array.from( doc.getMap( 'document' ).values() ) as Y.Text[];
	doc.transact( () => {
		for ( let edit = 0; edit < edits; edit += 1 ) {
			const text = texts[ edit % texts.length ];
			assert.ok( text );
			const position = ( edit * 7919 ) % text.length;
			text.insert( position, 'ab' );
			text.delete( ( position + 3 ) % ( text.length - 2 ), 2 );
		}
	} );
}

function encodedSize( doc: Y.Doc ): number {
	return Y.encodeStateAsUpdate( doc ).byteLength;
}

function content( doc: Y.Doc ): string {
	return JSON.stringify( doc.getMap( 'document' ).toJSON() );
}

/** A document as the server holds it: it received the updates and did not read the types. */
function asServerDocument( doc: Y.Doc ): Y.Doc {
	const serverDoc = new Y.Doc();
	Y.applyUpdate( serverDoc, Y.encodeStateAsUpdate( doc ) );
	return serverDoc;
}

function fromUpdate( update: Uint8Array ): Y.Doc {
	const doc = new Y.Doc();
	Y.applyUpdate( doc, update );
	return doc;
}

describe( 'cleanDocument', () => {
	it( 'makes a much smaller copy with the same content from a document with many edits', () => {
		const doc = new Y.Doc();
		writePost( doc );
		addHistory( doc, 5000 );

		const cleanUpdate = cleanDocument( asServerDocument( doc ) );

		assert.ok( cleanUpdate );
		assert.ok( cleanUpdate.byteLength * 10 < encodedSize( doc ) );
		assert.strictEqual( content( fromUpdate( cleanUpdate ) ), content( doc ) );
	} );

	it( 'does not change the document that it copies', () => {
		const doc = new Y.Doc();
		writePost( doc );
		addHistory( doc, 5000 );
		const serverDoc = asServerDocument( doc );
		const before = Y.encodeStateAsUpdate( serverDoc );

		cleanDocument( serverDoc );

		assert.deepStrictEqual( Y.encodeStateAsUpdate( serverDoc ), before );
	} );

	it( 'makes a copy that stays small when the large document is merged into it', () => {
		const doc = new Y.Doc();
		writePost( doc );
		addHistory( doc, 5000 );
		const cleanUpdate = cleanDocument( asServerDocument( doc ) );
		assert.ok( cleanUpdate );
		const clean = fromUpdate( cleanUpdate );

		// A tab that reloads starts from the large document that WordPress saved.
		const reloadedTab = asServerDocument( doc );
		const upload = Y.encodeStateAsUpdate( reloadedTab, Y.encodeStateVector( clean ) );
		Y.applyUpdate( clean, upload );
		Y.applyUpdate(
			reloadedTab,
			Y.encodeStateAsUpdate( clean, Y.encodeStateVector( reloadedTab ) )
		);

		// The tab has no item that the clean copy lacks. It sends only its list of
		// deleted ranges, which Yjs always sends.
		assert.ok( upload.byteLength * 20 < encodedSize( doc ) );
		assert.strictEqual( encodedSize( clean ), cleanUpdate.byteLength );
		assert.strictEqual( encodedSize( reloadedTab ), cleanUpdate.byteLength );
		assert.strictEqual( content( reloadedTab ), content( doc ) );
	} );

	it( 'drops text that a tab wrote to the large document and did not send before the reset', () => {
		const doc = new Y.Doc();
		writePost( doc );
		const cleanUpdate = cleanDocument( asServerDocument( doc ) );
		assert.ok( cleanUpdate );
		const clean = fromUpdate( cleanUpdate );
		const before = content( clean );

		// This is why a tab from before a reset must reload and must not join again.
		( doc.getMap( 'document' ).get( 'paragraph-0' ) as Y.Text ).insert( 0, 'not sent ' );
		Y.applyUpdate( clean, Y.encodeStateAsUpdate( doc, Y.encodeStateVector( clean ) ) );

		assert.strictEqual( content( clean ), before );
	} );

	it( 'makes a copy of about the same size from a new document', () => {
		const doc = new Y.Doc();
		writePost( doc, 10, 20 * KB );

		const cleanUpdate = cleanDocument( asServerDocument( doc ) );

		assert.ok( cleanUpdate );
		assert.ok( encodedSize( doc ) / cleanUpdate.byteLength < 1.1 );
	} );

	it( 'keeps nested values and values that are not Yjs types', () => {
		const doc = new Y.Doc();
		const blocks = new Y.Array< Y.Map< unknown > >();
		const block = new Y.Map< unknown >();
		const attributes = new Y.Map< unknown >();
		attributes.set( 'content', new Y.Text( 'A paragraph' ) );
		block.set( 'name', 'core/paragraph' );
		block.set( 'attributes', attributes );
		blocks.push( [ block ] );
		doc.getMap( 'document' ).set( 'blocks', blocks );
		doc.getMap( 'document' ).set( 'status', 'draft' );
		doc.getMap( 'state' ).set( 'savedAt', 1234 );

		const cleanUpdate = cleanDocument( asServerDocument( doc ) );

		assert.ok( cleanUpdate );
		const clean = fromUpdate( cleanUpdate );
		assert.deepStrictEqual( clean.getMap( 'document' ).toJSON(), {
			blocks: [ { name: 'core/paragraph', attributes: { content: 'A paragraph' } } ],
			status: 'draft',
		} );
		assert.deepStrictEqual( clean.getMap( 'state' ).toJSON(), { savedAt: 1234 } );
	} );

	it( 'gives each later copy a higher client ID, so that its values win', () => {
		const doc = new Y.Doc();
		writePost( doc );
		const firstUpdate = cleanDocument( asServerDocument( doc ) );
		assert.ok( firstUpdate );
		const secondUpdate = cleanDocument( fromUpdate( firstUpdate ) );
		assert.ok( secondUpdate );

		const clientIds = ( update: Uint8Array ): number[] =>
			Array.from( Y.decodeStateVector( Y.encodeStateVectorFromUpdate( update ) ).keys() );
		const firstId = Math.max( ...clientIds( firstUpdate ) );
		const secondId = Math.max( ...clientIds( secondUpdate ) );

		assert.ok( firstId > 2 ** 32 );
		assert.ok( secondId > firstId );
	} );

	it( 'returns null for a document that is not made of top-level maps', () => {
		const doc = new Y.Doc();
		doc.getText( 'content' ).insert( 0, 'top-level text' );

		assert.strictEqual( cleanDocument( asServerDocument( doc ) ), null );
	} );
} );

describe( 'watchDocumentSize', () => {
	let events: DocumentSizeEvent[];

	function watch( room: string, limits: DocumentSizeLimits = LIMITS ): Y.Doc {
		const doc = new Y.Doc();
		watchDocumentSize(
			doc,
			room,
			limits,
			() => 3,
			event => events.push( event )
		);
		return doc;
	}

	beforeEach( () => {
		events = [];
		clearDocumentResetState();
	} );

	it( 'does not measure a document until it has applied enough bytes of updates', () => {
		const doc = watch( 'room-1' );

		writePost( doc, 10, 200 ); // About 2 KB.
		assert.strictEqual( events.length, 0 );

		writePost( doc, 10, 800 ); // About 8 KB more.
		assert.strictEqual( events.length, 1 );
		assert.strictEqual( events[ 0 ]?.reset, false );
		assert.strictEqual( events[ 0 ]?.room, 'room-1' );
		assert.strictEqual( events[ 0 ]?.connections, 3 );
		assert.strictEqual( events[ 0 ]?.bytes, encodedSize( doc ) );
		// The server makes a clean copy only for a document over the limit.
		assert.strictEqual( events[ 0 ]?.cleanBytes, null );
	} );

	it( 'resets a document that is over the limit and mostly history', () => {
		const doc = watch( 'room-1' );
		writePost( doc );

		addHistory( doc, 5000 );

		const resets = events.filter( event => event.reset );
		assert.strictEqual( resets.length, 1 );
		assert.ok( ( resets[ 0 ]?.bytes ?? 0 ) >= LIMITS.maxBytes );
		assert.ok( ( resets[ 0 ]?.cleanBytes ?? Infinity ) * LIMITS.minRatio <= encodedSize( doc ) );
	} );

	it( 'does not reset a document that is over the limit but mostly content', () => {
		const doc = watch( 'room-1' );

		writePost( doc, 10, 20 * KB );

		assert.ok( encodedSize( doc ) > LIMITS.maxBytes );
		assert.strictEqual( events.length, 1 );
		assert.strictEqual( events[ 0 ]?.reset, false );
		assert.ok( ( events[ 0 ]?.cleanBytes ?? 0 ) * LIMITS.minRatio > encodedSize( doc ) );
	} );

	it( 'makes one clean copy per cooldown for a document that a reset cannot make smaller', testContext => {
		testContext.mock.timers.enable( { apis: [ 'Date' ], now: 1_000_000 } );
		const doc = watch( 'room-1' );
		writePost( doc, 10, 20 * KB );
		assert.notStrictEqual( events.at( -1 )?.cleanBytes, null );

		testContext.mock.timers.tick( LIMITS.cooldown - 1 );
		addHistory( doc, 1500 );
		assert.strictEqual( events.at( -1 )?.cleanBytes, null );

		testContext.mock.timers.tick( 1 );
		addHistory( doc, 1500 );
		assert.notStrictEqual( events.at( -1 )?.cleanBytes, null );
		assert.ok( events.every( event => ! event.reset ) );
	} );

	it( 'does not reset a document that is mostly history but under the limit', () => {
		const doc = watch( 'room-1' );
		writePost( doc );

		addHistory( doc, 1500 );

		assert.ok( encodedSize( doc ) < LIMITS.maxBytes );
		assert.ok( events.length > 0 );
		assert.ok( events.every( event => ! event.reset && event.cleanBytes === null ) );
	} );

	it( 'measures but never resets when the limit is 0', () => {
		const doc = watch( 'room-1', { ...LIMITS, maxBytes: 0 } );
		writePost( doc );

		addHistory( doc, 5000 );

		assert.ok( events.length > 0 );
		assert.ok( events.every( event => ! event.reset ) );
	} );

	it( 'reports no more events for a document after its reset', () => {
		const doc = watch( 'room-1' );
		writePost( doc );
		addHistory( doc, 5000 );
		const eventCount = events.length;

		addHistory( doc, 5000 );

		assert.strictEqual( events.length, eventCount );
	} );

	it( 'does not reset the same room again during the cooldown', testContext => {
		testContext.mock.timers.enable( { apis: [ 'Date' ], now: 1_000_000 } );
		const first = watch( 'room-1' );
		writePost( first );
		addHistory( first, 5000 );
		assert.strictEqual( events.filter( event => event.reset ).length, 1 );

		// A tab brings the large document back before the cooldown ends.
		testContext.mock.timers.tick( LIMITS.cooldown - 1 );
		const second = watch( 'room-1' );
		Y.applyUpdate( second, Y.encodeStateAsUpdate( first ) );
		assert.strictEqual( events.filter( event => event.reset ).length, 1 );

		// Another room is not affected by the cooldown of the first.
		const other = watch( 'room-2' );
		Y.applyUpdate( other, Y.encodeStateAsUpdate( first ) );
		assert.strictEqual( events.filter( event => event.reset ).length, 2 );

		// After the cooldown, the next measurement resets the room again.
		testContext.mock.timers.tick( 1 );
		addHistory( second, 3000 );
		assert.strictEqual( events.filter( event => event.reset ).length, 3 );
	} );
} );

describe( 'applyHeldDocument', () => {
	const noop = (): void => undefined;

	/** Reset a room. Returns the large document. */
	function resetRoom( room: string, limits: DocumentSizeLimits = LIMITS ): Y.Doc {
		const doc = new Y.Doc();
		let wasReset = false;
		watchDocumentSize(
			doc,
			room,
			limits,
			() => 1,
			event => {
				wasReset ||= event.reset;
			}
		);
		writePost( doc );
		addHistory( doc, 5000 );
		assert.ok( wasReset );
		return doc;
	}

	beforeEach( () => {
		clearDocumentResetState();
	} );

	it( 'gives the clean document of a reset room to the next document of that room', () => {
		const large = resetRoom( 'room-1' );

		const next = new Y.Doc();
		applyHeldDocument( 'room-1', next );

		assert.strictEqual( content( next ), content( large ) );
		assert.ok( encodedSize( next ) * 10 < encodedSize( large ) );
	} );

	it( 'gives the clean document one time', () => {
		resetRoom( 'room-1' );
		applyHeldDocument( 'room-1', new Y.Doc() );

		const later = new Y.Doc();
		applyHeldDocument( 'room-1', later );

		assert.ok( encodedSize( later ) < 10 );
	} );

	it( 'gives nothing to another room', () => {
		resetRoom( 'room-1' );

		const other = new Y.Doc();
		applyHeldDocument( 'room-2', other );

		assert.ok( encodedSize( other ) < 10 );
	} );

	it( 'gives nothing after the hold time', testContext => {
		testContext.mock.timers.enable( { apis: [ 'Date', 'setTimeout' ], now: 1_000_000 } );
		resetRoom( 'room-1' );
		resetRoom( 'room-2' );

		testContext.mock.timers.tick( LIMITS.holdTime - 1 );
		const inTime = new Y.Doc();
		applyHeldDocument( 'room-1', inTime );
		assert.ok( encodedSize( inTime ) > 1000 );

		testContext.mock.timers.tick( 1 );
		const late = new Y.Doc();
		applyHeldDocument( 'room-2', late );
		assert.ok( encodedSize( late ) < 10 );
	} );

	it( 'does nothing for a room that was not reset', () => {
		const doc = new Y.Doc();
		doc.on( 'update', noop );

		applyHeldDocument( 'room-1', doc );

		assert.ok( encodedSize( doc ) < 10 );
	} );
} );

describe( 'local room backend document reset', () => {
	const ROOM = 'site-7/postType/post-1';

	interface TestConnection {
		connection: RoomConnection;
		frames: RoomFrame[];
		closeReasons: Array< RoomCloseReason | undefined >;
	}

	let events: DocumentSizeEvent[];

	function connect( room: string ): TestConnection {
		const frames: RoomFrame[] = [];
		const closeReasons: Array< RoomCloseReason | undefined > = [];
		const connection = localRoomBackend.createConnection( room, {
			send: ( frame, callback ) => {
				frames.push( frame );
				callback?.();
			},
			onClose: reason => closeReasons.push( reason ),
			pause: () => undefined,
			resume: () => undefined,
		} );
		connection.open();
		return { connection, frames, closeReasons };
	}

	/** Send the full state of a document as one sync update, as a tab does when it joins. */
	function upload( { connection }: TestConnection, doc: Y.Doc ): void {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint( encoder, 0 );
		encoding.writeVarUint( encoder, 2 );
		encoding.writeVarUint8Array( encoder, Y.encodeStateAsUpdate( doc ) );
		connection.receive( encoding.toUint8Array( encoder ) );
	}

	function largeDocument(): Y.Doc {
		const doc = new Y.Doc();
		writePost( doc );
		addHistory( doc, 5000 );
		return doc;
	}

	beforeEach( () => {
		events = [];
		clearDocumentResetState();
		setPersistence( new NoopPersistenceProvider() );
		setDocumentSizeLimits( LIMITS );
		setDocumentSizeListener( event => events.push( event ) );
	} );

	afterEach( () => {
		setDocumentSizeListener( undefined );
		for ( const doc of Array.from( docs.values() ) ) {
			for ( const socket of Array.from( doc.conns.keys() ) ) {
				( socket as { close: () => void } ).close();
			}
		}
		docs.clear();
	} );

	it( 'closes each connection of the room with the reset reason and destroys the document', () => {
		const first = connect( ROOM );
		const second = connect( ROOM );
		const serverDoc = docs.get( ROOM );
		assert.ok( serverDoc );

		upload( first, largeDocument() );

		assert.deepStrictEqual( first.closeReasons, [ 'document_reset' ] );
		assert.deepStrictEqual( second.closeReasons, [ 'document_reset' ] );
		assert.strictEqual( docs.has( ROOM ), false );
		assert.strictEqual( serverDoc.conns.size, 0 );
		const reset = events.find( event => event.reset );
		assert.ok( reset );
		assert.strictEqual( reset.room, ROOM );
		assert.strictEqual( reset.connections, 2 );
	} );

	it( 'gives the first client that joins after the reset the clean document', () => {
		const first = connect( ROOM );
		const large = largeDocument();
		upload( first, large );
		assert.deepStrictEqual( first.closeReasons, [ 'document_reset' ] );

		connect( ROOM );

		const newDoc = docs.get( ROOM );
		assert.ok( newDoc );
		assert.strictEqual( content( newDoc ), content( large ) );
		assert.ok( encodedSize( newDoc ) * 10 < encodedSize( large ) );
	} );

	it( 'stays small when a reloaded tab joins with the large document that WordPress saved', () => {
		const first = connect( ROOM );
		const large = largeDocument();
		upload( first, large );
		const reloaded = connect( ROOM );
		const cleanBytes = encodedSize( docs.get( ROOM ) as Y.Doc );

		upload( reloaded, large );

		assert.deepStrictEqual( reloaded.closeReasons, [] );
		assert.strictEqual( encodedSize( docs.get( ROOM ) as Y.Doc ), cleanBytes );
		assert.strictEqual( events.filter( event => event.reset ).length, 1 );
	} );

	it( 'keeps an edit that reached the server before the reset and was not saved', () => {
		const first = connect( ROOM );
		const large = largeDocument();
		const saved = Y.encodeStateAsUpdate( large );
		( large.getMap( 'document' ).get( 'paragraph-0' ) as Y.Text ).insert( 0, 'not saved ' );
		upload( first, large );
		assert.deepStrictEqual( first.closeReasons, [ 'document_reset' ] );

		// The reloaded tab starts from the saved document, without the edit.
		const reloaded = connect( ROOM );
		const reloadedDocument = new Y.Doc();
		Y.applyUpdate( reloadedDocument, saved );
		upload( reloaded, reloadedDocument );
		const serverDoc = docs.get( ROOM ) as Y.Doc;
		Y.applyUpdate( reloadedDocument, Y.encodeStateAsUpdate( serverDoc ) );

		assert.ok( content( reloadedDocument ).includes( 'not saved ' ) );
		assert.strictEqual( content( reloadedDocument ), content( large ) );
	} );

	it( 'sends nothing to a connection after its room was reset', () => {
		const first = connect( ROOM );
		const second = connect( ROOM );
		upload( first, largeDocument() );
		const frameCount = second.frames.length;

		// A late message from the tab that has not yet handled the close.
		upload( first, largeDocument() );

		assert.strictEqual( second.frames.length, frameCount );
		assert.strictEqual( docs.has( ROOM ), false );
	} );

	it( 'reports a normal close without a reason', () => {
		const first = connect( ROOM );

		first.connection.close();

		assert.deepStrictEqual( first.closeReasons, [ undefined ] );
	} );

	it( 'keeps a room whose large document is mostly content', () => {
		const first = connect( ROOM );
		const second = connect( ROOM );
		const doc = new Y.Doc();
		writePost( doc, 10, 20 * KB );

		upload( first, doc );

		assert.deepStrictEqual( first.closeReasons, [] );
		assert.deepStrictEqual( second.closeReasons, [] );
		assert.strictEqual( docs.get( ROOM )?.conns.size, 2 );
	} );

	it( 'does not reset another room', () => {
		const large = connect( ROOM );
		const other = connect( 'site-7/postType/post-2' );

		upload( large, largeDocument() );

		assert.deepStrictEqual( other.closeReasons, [] );
		assert.strictEqual( docs.get( 'site-7/postType/post-2' )?.conns.size, 1 );
	} );

	it( 'does not measure a collection room', () => {
		const collection = connect( 'site-7/postType/post-collection' );

		upload( collection, largeDocument() );

		assert.deepStrictEqual( collection.closeReasons, [] );
		assert.strictEqual( events.length, 0 );
		collection.connection.close();
	} );
} );
