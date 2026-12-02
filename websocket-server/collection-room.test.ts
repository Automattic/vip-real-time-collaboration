import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import * as Y from 'yjs';

import { isCollectionRoom, setupCollectionConnection } from './collection-room';

const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;
const REMOTE = 'remote';

function syncMessage( syncType: number, payload: Uint8Array ): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, 0 );
	encoding.writeVarUint( encoder, syncType );
	encoding.writeVarUint8Array( encoder, payload );
	return encoding.toUint8Array( encoder );
}

function syncPayload( message: Uint8Array ): Uint8Array {
	const decoder = decoding.createDecoder( message );
	decoding.readVarUint( decoder );
	decoding.readVarUint( decoder );
	return decoding.readVarUint8Array( decoder );
}

class FakeSocket extends EventEmitter {
	public readonly sent: Uint8Array[] = [];
	public closed = false;

	public send(
		data: Uint8Array,
		_options: { binary?: boolean },
		callback?: ( error?: Error ) => void
	): void {
		if ( this.closed ) {
			callback?.( new Error( 'Socket is closed' ) );
			return;
		}
		this.sent.push( data );
		callback?.();
	}

	public close(): void {
		if ( this.closed ) {
			return;
		}
		this.closed = true;
		this.emit( 'close' );
	}
}

const openTabs = new Set< Tab >();
let roomCounter = 0;

function uniqueRoom(): string {
	roomCounter += 1;
	return `site-${ roomCounter }/postType/post-collection`;
}

/** An editor tab: a Yjs document that talks to the room as y-websocket does. */
class Tab {
	public socket = new FakeSocket();
	/** Each `savedAt` value that the tab saw as a remote change. */
	public readonly remoteSaves: unknown[] = [];
	private delivered = 0;

	public constructor(
		private readonly room: string,
		public readonly doc: Y.Doc = new Y.Doc()
	) {
		const state = doc.getMap( 'state' );
		state.observe( ( event, transaction ) => {
			if ( ! transaction.local && event.keysChanged.has( 'savedAt' ) ) {
				this.remoteSaves.push( state.get( 'savedAt' ) );
			}
		} );
		doc.on( 'update', ( update: Uint8Array, origin: unknown ) => {
			if ( origin !== REMOTE && ! this.socket.closed ) {
				this.socket.emit( 'message', syncMessage( SYNC_UPDATE, update ) );
			}
		} );
		openTabs.add( this );
		this.connect();
	}

	/** Open a new connection with the document that the tab already has. */
	public connect(): void {
		this.socket.close();
		this.socket = new FakeSocket();
		this.delivered = 0;
		setupCollectionConnection( this.socket, this.room );
		this.socket.emit( 'message', syncMessage( SYNC_STEP1, Y.encodeStateVector( this.doc ) ) );
		this.receive();
	}

	/** Apply the sync messages that the server sent since the last call. */
	public receive(): void {
		for ( const message of this.socket.sent.slice( this.delivered ) ) {
			if ( message[ 0 ] === 0 && ( message[ 1 ] === SYNC_STEP2 || message[ 1 ] === SYNC_UPDATE ) ) {
				Y.applyUpdate( this.doc, syncPayload( message ), REMOTE );
			}
		}
		this.delivered = this.socket.sent.length;
	}

	public save( savedAt: number ): void {
		this.doc.transact( () => {
			this.doc.getMap( 'state' ).set( 'savedAt', savedAt );
			this.doc.getMap( 'state' ).set( 'savedBy', this.doc.clientID );
		} );
		openTabs.forEach( tab => tab.receive() );
	}

	public get savedAt(): unknown {
		return this.doc.getMap( 'state' ).get( 'savedAt' );
	}

	public get hasPendingUpdates(): boolean {
		return this.doc.store.pendingStructs !== null || this.doc.store.pendingDs !== null;
	}
}

/** A document as an unpatched tab holds it: many sessions wrote `version`, and some saved. */
function documentWithOldHistory(): Y.Doc {
	const history = new Y.Doc();
	for ( let session = 0; session < 300; session += 1 ) {
		const doc = new Y.Doc();
		if ( session % 5 !== 0 ) {
			Y.applyUpdate( doc, Y.encodeStateAsUpdate( history ) );
		}
		doc.getMap( 'state' ).set( 'version', 1 );
		if ( session % 3 === 0 ) {
			doc.getMap( 'state' ).set( 'savedAt', 1_000_000_000_000 + session );
			doc.getMap( 'state' ).set( 'savedBy', doc.clientID );
		}
		Y.applyUpdate( history, Y.encodeStateAsUpdate( doc ) );
	}
	const tabDocument = new Y.Doc();
	tabDocument.getMap( 'state' ).set( 'version', 1 );
	Y.applyUpdate( tabDocument, Y.encodeStateAsUpdate( history ) );
	return tabDocument;
}

function serverDocumentBytes( room: string ): number {
	const probe = new FakeSocket();
	setupCollectionConnection( probe, room );
	probe.emit( 'message', syncMessage( SYNC_STEP1, Y.encodeStateVector( new Y.Doc() ) ) );
	const bytes = probe.sent[ 0 ]?.byteLength ?? 0;
	probe.close();
	return bytes;
}

afterEach( () => {
	openTabs.forEach( tab => tab.socket.close() );
	openTabs.clear();
} );

describe( 'isCollectionRoom', () => {
	it( 'accepts collection rooms and rejects entity rooms', () => {
		assert.strictEqual( isCollectionRoom( 'site-7/postType/post-collection' ), true );
		assert.strictEqual( isCollectionRoom( 'site-7/taxonomy/category-collection' ), true );
		assert.strictEqual( isCollectionRoom( 'site-7/other/kind-collection' ), true );
		assert.strictEqual( isCollectionRoom( 'site-7/postType/post-12' ), false );
		assert.strictEqual( isCollectionRoom( 'site-7/postType/my-collection-12' ), false );
		assert.strictEqual( isCollectionRoom( 'site-7/post-1' ), false );
	} );
} );

describe( 'setupCollectionConnection', () => {
	it( 'does not ask a tab for its document', () => {
		const socket = new FakeSocket();
		setupCollectionConnection( socket, uniqueRoom() );

		assert.strictEqual( socket.sent.length, 0 );
		socket.close();
	} );

	it( 'replies to sync step 1 with its full document and does not read the state vector', () => {
		const room = uniqueRoom();
		const fresh = new Tab( room );
		fresh.save( 1_800_000_000_000 );

		const socket = new FakeSocket();
		setupCollectionConnection( socket, room );
		socket.emit( 'message', syncMessage( SYNC_STEP1, Uint8Array.of( 255, 255, 255 ) ) );

		assert.strictEqual( socket.sent.length, 1 );
		const [ reply ] = socket.sent;
		assert.ok( reply );
		assert.deepStrictEqual( [ reply[ 0 ], reply[ 1 ] ], [ 0, SYNC_STEP2 ] );
		const copy = new Y.Doc();
		Y.applyUpdate( copy, syncPayload( reply ) );
		assert.strictEqual( copy.getMap( 'state' ).get( 'savedAt' ), 1_800_000_000_000 );
		socket.close();
	} );

	it( 'skips the saving tab and delivers the next peer save after consecutive local saves', () => {
		const room = uniqueRoom();
		const old = new Tab( room, documentWithOldHistory() );
		const fresh = new Tab( room );

		fresh.save( 1_800_000_000_001 );
		fresh.save( 1_800_000_000_002 );
		assert.deepStrictEqual( fresh.remoteSaves, [] );
		assert.deepStrictEqual( old.remoteSaves, [ 1_800_000_000_001, 1_800_000_000_002 ] );

		old.save( 1_800_000_000_003 );
		assert.deepStrictEqual( fresh.remoteSaves, [ 1_800_000_000_003 ] );
		assert.deepStrictEqual( old.remoteSaves, [ 1_800_000_000_001, 1_800_000_000_002 ] );

		for ( const tab of [ old, fresh ] ) {
			assert.strictEqual( tab.savedAt, 1_800_000_000_003 );
			assert.strictEqual( tab.hasPendingUpdates, false );
		}
	} );

	it( 'never stores the history of a tab', () => {
		const room = uniqueRoom();
		const old = new Tab( room, documentWithOldHistory() );
		const fresh = new Tab( room );
		assert.ok( Y.encodeStateAsUpdate( old.doc ).byteLength > 5_000 );

		// A tab uploads its history as sync step 2. The server must drop it.
		old.socket.emit( 'message', syncMessage( SYNC_STEP2, Y.encodeStateAsUpdate( old.doc ) ) );
		for ( let save = 0; save < 500; save += 1 ) {
			( save % 2 ? old : fresh ).save( 1_800_000_000_000 + save );
		}

		assert.ok( serverDocumentBytes( room ) < 100 );
		assert.strictEqual( fresh.doc.store.clients.size, 2 ); // The server and the tab.
		assert.strictEqual( fresh.savedAt, 1_800_000_000_499 );
		assert.strictEqual( old.savedAt, 1_800_000_000_499 );
	} );

	it( 'sends later saves to a tab that joins late', () => {
		const room = uniqueRoom();
		const first = new Tab( room );
		first.save( 1_800_000_000_001 );
		first.save( 1_800_000_000_002 );

		const late = new Tab( room );
		assert.strictEqual( late.savedAt, 1_800_000_000_002 );
		first.save( 1_800_000_000_003 );
		late.save( 1_800_000_000_004 );

		assert.deepStrictEqual( late.remoteSaves, [ 1_800_000_000_002, 1_800_000_000_003 ] );
		assert.strictEqual( first.savedAt, 1_800_000_000_004 );
		assert.strictEqual( late.hasPendingUpdates, false );
	} );

	it( 'does not relay the version marker of an unpatched tab as a save', () => {
		const room = uniqueRoom();
		const unpatched = new Tab( room );
		const other = new Tab( room );
		const sentBefore = other.socket.sent.length;

		unpatched.doc.getMap( 'state' ).set( 'version', 1 );

		assert.strictEqual( other.socket.sent.length, sentBefore );
		unpatched.save( 1_800_000_000_001 );
		assert.deepStrictEqual( other.remoteSaves, [ 1_800_000_000_001 ] );
	} );

	it( 'ignores awareness, oversized, malformed and unknown messages', () => {
		const room = uniqueRoom();
		const tab = new Tab( room );
		const sentBefore = tab.socket.sent.length;
		const largeDocument = new Y.Doc();
		largeDocument.getMap( 'state' ).set( 'savedAt', 1_800_000_000_000 );
		largeDocument.getMap( 'state' ).set( 'padding', 'x'.repeat( 2_000 ) );

		tab.socket.emit( 'message', Uint8Array.of( 1, 1, 0 ) );
		tab.socket.emit(
			'message',
			syncMessage( SYNC_UPDATE, Y.encodeStateAsUpdate( largeDocument ) )
		);
		tab.socket.emit( 'message', syncMessage( SYNC_UPDATE, Uint8Array.of( 9, 9, 9 ) ) );
		tab.socket.emit( 'message', Uint8Array.of( 0, 2 ) );
		tab.socket.emit( 'message', Uint8Array.of( 0, 7, 0 ) );
		tab.socket.emit( 'message', new Uint8Array( 0 ) );
		tab.socket.emit( 'message', 'text' );

		assert.strictEqual( tab.socket.sent.length, sentBefore );
		assert.strictEqual( tab.socket.closed, false );
	} );

	it( 'replaces the value in a tab that kept the document of an earlier room', () => {
		const room = uniqueRoom();
		const kept = new Tab( room, documentWithOldHistory() );
		const other = new Tab( room );
		other.save( 1_800_000_000_001 );
		kept.save( 1_800_000_000_002 );

		// Each socket closes, as in a server restart. The server makes a new document.
		kept.socket.close();
		other.socket.close();
		kept.connect();
		const fresh = new Tab( room );
		assert.strictEqual( kept.savedAt, 1_800_000_000_002 );

		fresh.save( 1_700_000_000_000 );
		assert.strictEqual( kept.savedAt, 1_700_000_000_000 );
		kept.save( 1_800_000_000_003 );
		assert.strictEqual( fresh.savedAt, 1_800_000_000_003 );
		assert.strictEqual( kept.hasPendingUpdates, false );
	} );

	it( 'stops sending to a socket after it closes', () => {
		const room = uniqueRoom();
		const first = new Tab( room );
		const second = new Tab( room );
		second.socket.close();
		const sentBefore = second.socket.sent.length;

		first.save( 1_800_000_000_001 );

		assert.strictEqual( second.socket.sent.length, sentBefore );
		assert.deepStrictEqual( first.remoteSaves, [] );
	} );

	it( 'sends an empty awareness message as a keepalive', t => {
		t.mock.timers.enable( { apis: [ 'setInterval' ] } );
		try {
			const socket = new FakeSocket();
			setupCollectionConnection( socket, uniqueRoom() );

			t.mock.timers.tick( 15_000 );
			t.mock.timers.tick( 15_000 );

			assert.strictEqual( socket.sent.length, 2 );
			const [ keepalive ] = socket.sent;
			assert.ok( keepalive );
			// An awareness message whose update lists zero clients.
			const decoder = decoding.createDecoder( keepalive );
			assert.strictEqual( decoding.readVarUint( decoder ), 1 );
			assert.deepStrictEqual( Array.from( decoding.readVarUint8Array( decoder ) ), [ 0 ] );
			assert.strictEqual( decoding.hasContent( decoder ), false );
			socket.close();
		} finally {
			t.mock.timers.reset();
		}
	} );

	it( 'stops the keepalive when the room is empty', t => {
		t.mock.timers.enable( { apis: [ 'setInterval' ] } );
		try {
			const first = new FakeSocket();
			const second = new FakeSocket();
			const room = uniqueRoom();
			setupCollectionConnection( first, room );
			setupCollectionConnection( second, room );

			first.close();
			t.mock.timers.tick( 15_000 );
			assert.strictEqual( second.sent.length, 1 );

			// Report the close without the flag that makes `send` fail, so that a
			// keepalive would be recorded if the room still sent one.
			second.emit( 'close' );
			t.mock.timers.tick( 60_000 );

			assert.strictEqual( second.sent.length, 1 );
		} finally {
			t.mock.timers.reset();
		}
	} );
} );
