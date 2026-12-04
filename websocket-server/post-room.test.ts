import './test-env';

import { setPersistence } from '@y/websocket-server/utils';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
// y-protocols comes with @y/websocket-server, as the server uses it.
// eslint-disable-next-line import/no-extraneous-dependencies
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { GenerationBridge } from './generation-bridge';
import { NoopPersistenceProvider } from './noop-persistence-provider';
import {
	deleteAllPostRoomsForTests,
	getPostRoomBridgeForTests,
	getPostRoomDoc,
	getPostRoomGeneration,
	rotationSettings,
	setRotationReporter,
	type RotationRecord,
} from './post-room';
import { decodeMessage } from './protocol';
import { localRoomBackend, type RoomConnection } from './room-backend';
import {
	CAPABILITY_ROTATION,
	ROOM_DOCUMENT_REPLACED_CLOSE_CODE,
	decodeServerRotationMessage,
	encodeClientRotationMessage,
	isRotationPayload,
	type ServerRotationMessage,
} from './rotation-protocol';

const defaults = { ...rotationSettings };
let roomCounter = 0;
let records: RotationRecord[] = [];

function uniqueRoom(): string {
	roomCounter += 1;
	return `site-1/postType/post-${ 1000 + roomCounter }`;
}

const wait = ( ms: number ) => new Promise( resolve => setTimeout( resolve, ms ) );

function generationOf( doc: Y.Doc ): number | null {
	if ( doc.store.clients.size === 0 ) {
		return null;
	}
	const generation = doc.getMap( 'state' ).get( 'generation' );
	return typeof generation === 'number' ? generation : 0;
}

function generationIdOf( doc: Y.Doc ): number {
	const id = doc.getMap( 'state' ).get( 'generationId' );
	return typeof id === 'number' ? id : 0;
}

/** What Gutenberg's `rebuildCrdtDoc` does for this test's schema. */
function rebuild( doc: Y.Doc ): Uint8Array {
	const target = new Y.Doc();
	target.transact( () => {
		const record = target.getMap( 'document' );
		doc.getMap( 'document' ).forEach( ( value, key ) => {
			if ( value instanceof Y.Text ) {
				const text = new Y.Text();
				text.applyDelta( value.toDelta() as Array< Record< string, unknown > > );
				record.set( key, text );
			} else {
				record.set( key, value );
			}
		} );
		const state = target.getMap( 'state' );
		doc.getMap( 'state' ).forEach( ( value, key ) => state.set( key, value ) );
		state.set( 'generation', ( generationOf( doc ) ?? 0 ) + 1 );
	} );
	return Y.encodeStateAsUpdateV2( target );
}

interface ClientOptions {
	/** Send `hello`. Older clients do not. */
	hello?: boolean;
	capable?: boolean;
	/** Ignore `rebuild` requests. */
	ignoreRebuild?: boolean;
	/** Answer `rebuild` with this update instead. */
	rebuiltOverride?: ( doc: Y.Doc ) => Uint8Array;
	/** Say in `hello` that the client made edits while it was not synced. */
	unsyncedEdits?: boolean;
}

/** An editor tab that talks to the room as the plugin's client does. */
class Client {
	public doc: Y.Doc;
	public connection: RoomConnection | null = null;
	public readonly received: ServerRotationMessage[] = [];
	public closedByServer = false;
	public closeCode: number | undefined;
	/** Leave `replace` messages in the inbox, as if they were still on their way. */
	public delayReplace = false;
	public holding = false;
	/** From the server's `welcome`. */
	public roomInstance = 0;
	/** This client changed its current document. */
	public edited = false;
	private held: Array< () => void > = [];
	private readonly inbox: Uint8Array[] = [];
	private readonly onUpdate = ( update: Uint8Array, origin: unknown ) => {
		if ( origin !== this ) {
			this.send( syncMessage( 2, update ) );
		}
	};

	public constructor(
		private readonly room: string,
		private readonly options: ClientOptions = {},
		doc?: Y.Doc
	) {
		this.doc = doc ?? new Y.Doc();
		this.connect();
	}

	public connect(): void {
		this.doc.on( 'update', this.onUpdate );
		this.closedByServer = false;
		this.connection = localRoomBackend.createConnection( this.room, {
			send: ( frame, callback ) => {
				const message = decodeMessage( frame.data );
				if ( message.type === 'data' ) {
					this.inbox.push( message.payload.slice() );
				}
				callback?.();
			},
			onClose: code => {
				this.closedByServer = true;
				this.closeCode = code;
				this.connection = null;
			},
			pause: () => undefined,
			resume: () => undefined,
		} );
		this.connection.open();
		if ( this.options.hello !== false ) {
			this.sendHello();
		}
		const encoder = encoding.createEncoder();
		encoding.writeVarUint( encoder, 0 );
		syncProtocol.writeSyncStep1( encoder, this.doc );
		this.send( encoding.toUint8Array( encoder ) );
	}

	public sendHello(): void {
		this.send(
			encodeClientRotationMessage( {
				kind: 'hello',
				capabilities: this.options.capable === false ? 0 : CAPABILITY_ROTATION,
				unsyncedEdits: this.options.unsyncedEdits ?? false,
				generation: generationOf( this.doc ),
				generationId: generationIdOf( this.doc ),
				edited: this.edited,
				roomInstance: this.roomInstance,
			} )
		);
	}

	public disconnect(): void {
		this.doc.off( 'update', this.onUpdate );
		this.connection?.close();
		this.connection = null;
	}

	public send( payload: Uint8Array ): void {
		this.connection?.receive( payload );
	}

	/** Edit the text, or hold the edit while holding. */
	public type( text: string ): void {
		this.edited = true;
		const edit = () =>
			this.doc.transact( () => {
				const record = this.doc.getMap( 'document' );
				let content = record.get( 'content' ) as Y.Text | undefined;
				if ( ! content ) {
					content = new Y.Text();
					record.set( 'content', content );
				}
				content.insert( content.length, text );
			} );
		if ( this.holding ) {
			this.held.push( edit );
		} else {
			edit();
		}
	}

	/** Make many small edits at different places, to grow the history. */
	public churn( rounds: number ): void {
		this.edited = true;
		for ( let round = 0; round < rounds; round++ ) {
			this.doc.transact( () => {
				const record = this.doc.getMap( 'document' );
				let churn = record.get( 'churn' ) as Y.Text | undefined;
				if ( ! churn ) {
					churn = new Y.Text();
					record.set( 'churn', churn );
				}
				churn.insert( ( round * 7 ) % Math.max( 1, churn.length ), `r${ round }` );
				if ( churn.length > 20 ) {
					churn.delete( ( round * 3 ) % 10, 2 );
				}
			} );
		}
	}

	public text(): string {
		const content: unknown = this.doc.getMap( 'document' ).get( 'content' );
		return content instanceof Y.Text ? content.toJSON() : '';
	}

	/** Whether a rotation message of this kind waits in the inbox. */
	public inboxHas( kind: ServerRotationMessage[ 'kind' ] ): boolean {
		return this.inbox.some(
			payload =>
				isRotationPayload( payload ) && decodeServerRotationMessage( payload ).kind === kind
		);
	}

	/** Handle the messages that the server sent. Returns whether there were any. */
	public process(): boolean {
		let any = false;
		const later: Uint8Array[] = [];
		while ( this.inbox.length > 0 ) {
			const payload = this.inbox.shift() as Uint8Array;
			if ( isRotationPayload( payload ) ) {
				const message = decodeServerRotationMessage( payload );
				if ( this.delayReplace && message.kind === 'replace' ) {
					later.push( payload );
					continue;
				}
				any = true;
				this.handleRotation( message );
				continue;
			}
			any = true;
			const decoder = decoding.createDecoder( payload );
			if ( decoding.readVarUint( decoder ) !== 0 ) {
				continue;
			}
			const encoder = encoding.createEncoder();
			encoding.writeVarUint( encoder, 0 );
			syncProtocol.readSyncMessage( decoder, encoder, this.doc, this );
			if ( encoding.length( encoder ) > 1 ) {
				this.send( encoding.toUint8Array( encoder ) );
			}
		}
		this.inbox.push( ...later );
		return any;
	}

	private applyHeld(): void {
		this.holding = false;
		this.held.splice( 0 ).forEach( edit => edit() );
	}

	private handleRotation( message: ServerRotationMessage ): void {
		if ( message.kind === 'welcome' ) {
			this.roomInstance = message.roomInstance;
			return;
		}
		this.received.push( message );
		switch ( message.kind ) {
			case 'hold':
				this.holding = true;
				// As the plugin's client, a stale client does not answer.
				if ( message.rotationId !== 0 ) {
					this.send(
						encodeClientRotationMessage( { kind: 'held', rotationId: message.rotationId } )
					);
				}
				return;
			case 'rebuild':
				if ( this.options.ignoreRebuild ) {
					return;
				}
				this.send(
					encodeClientRotationMessage( {
						kind: 'rebuilt',
						rotationId: message.rotationId,
						update: this.options.rebuiltOverride?.( this.doc ) ?? rebuild( this.doc ),
					} )
				);
				return;
			case 'replace': {
				this.disconnect();
				const doc = new Y.Doc();
				Y.applyUpdateV2( doc, message.update );
				this.doc = doc;
				this.edited = false;
				this.connect();
				this.applyHeld();
				return;
			}
			case 'release':
				this.applyHeld();
		}
	}
}

function syncMessage( type: number, payload: Uint8Array ): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint( encoder, 0 );
	encoding.writeVarUint( encoder, type );
	encoding.writeVarUint8Array( encoder, payload );
	return encoding.toUint8Array( encoder );
}

const clients = new Set< Client >();

function client( room: string, options?: ClientOptions, doc?: Y.Doc ): Client {
	const created = new Client( room, options, doc );
	clients.add( created );
	return created;
}

/** Deliver messages until every client is quiet. */
function settle(): void {
	for ( let round = 0; round < 100; round++ ) {
		let any = false;
		for ( const each of clients ) {
			any = each.process() || any;
		}
		if ( ! any ) {
			return;
		}
	}
	throw new Error( 'Clients did not settle' );
}

/** Wait for timers, delivering messages meanwhile. */
async function run( ms: number ): Promise< void > {
	const end = Date.now() + ms;
	do {
		settle();
		// eslint-disable-next-line no-await-in-loop -- Each round waits for the server's timers.
		await wait( 5 );
	} while ( Date.now() < end );
	settle();
}

describe( 'post room document rotation', () => {
	beforeEach( () => {
		Object.assign( rotationSettings, {
			thresholdBytes: 2000,
			cooldownMs: 0,
			timeoutMs: 200,
			staleClientTimeoutMs: 400,
			checkDebounceMs: 10,
			checkMaxWaitMs: 20,
		} );
		records = [];
		setRotationReporter( record => records.push( record ) );
	} );

	afterEach( () => {
		for ( const each of clients ) {
			each.disconnect();
		}
		clients.clear();
		deleteAllPostRoomsForTests();
		Object.assign( rotationSettings, defaults );
		setRotationReporter( () => undefined );
	} );

	it( 'rotates a room past the threshold and keeps every edit', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		settle();
		first.type( 'Hello' );
		settle();
		second.type( ' world' );
		first.churn( 200 );
		settle();
		const before = Y.encodeStateAsUpdate( getPostRoomDoc( room ) as Y.Doc ).byteLength;

		await run( 100 );

		assert.deepStrictEqual(
			records.map( record => record.outcome ),
			[ 'rotated' ]
		);
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		assert.strictEqual( generationOf( first.doc ), 1 );
		assert.strictEqual( generationOf( second.doc ), 1 );
		assert.strictEqual( first.text(), 'Hello world' );
		assert.strictEqual( second.text(), 'Hello world' );
		const after = Y.encodeStateAsUpdate( getPostRoomDoc( room ) as Y.Doc ).byteLength;
		assert.ok( after < before / 4, `${ after } should be much smaller than ${ before }` );

		// Edits after the rotation reach the other client.
		second.type( '!' );
		settle();
		assert.strictEqual( first.text(), 'Hello world!' );
	} );

	it( 'never rotates a room below the threshold', async () => {
		const room = uniqueRoom();
		const first = client( room );
		client( room );
		first.churn( 5 );
		await run( 100 );
		assert.deepStrictEqual( records, [] );
		assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
	} );

	it( 'skips a room with a client that cannot rotate', async () => {
		for ( const options of [ { hello: false }, { capable: false } ] ) {
			records = [];
			const room = uniqueRoom();
			const first = client( room );
			const older = client( room, options );
			settle();
			first.churn( 200 );
			// eslint-disable-next-line no-await-in-loop -- The cases run one after another.
			await run( 100 );

			assert.deepStrictEqual(
				records.map( record => [ record.outcome, record.reason ] ),
				[ [ 'skipped', 'client_without_rotation' ] ]
			);
			assert.strictEqual( first.received.length, 0 );
			assert.strictEqual( older.received.length, 0 );
			assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
		}
	} );

	it( 'releases everyone when the leader leaves during the rotation', async () => {
		const room = uniqueRoom();
		const leader = client( room, { ignoreRebuild: true } );
		const other = client( room );
		leader.type( '' );
		settle();
		leader.churn( 200 );
		await run( 30 );
		assert.ok( other.holding );

		// An edit while holding, and one from the leader that the other
		// client does not get until the rotation ends.
		other.type( 'kept' );
		// Gutenberg applies the leader's held edits before a remote change.
		// The server does not forward them to the held client.
		( leader.doc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 0, 'from leader ' );
		settle();
		assert.strictEqual( other.text(), '' );
		leader.disconnect();
		clients.delete( leader );
		settle();

		assert.deepStrictEqual(
			records.map( record => [ record.outcome, record.reason ] ),
			[ [ 'aborted', 'leader_left' ] ]
		);
		assert.strictEqual( other.holding, false );
		assert.strictEqual( other.text(), 'from leader kept' );
		assert.strictEqual(
			( getPostRoomDoc( room ) as Y.Doc ).getMap( 'document' ).get( 'content' )?.toString(),
			'from leader kept'
		);
		assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
	} );

	it( 'releases everyone when the rotation times out', async () => {
		const room = uniqueRoom();
		const leader = client( room, { ignoreRebuild: true } );
		const other = client( room );
		leader.type( '' );
		settle();
		leader.churn( 200 );
		await run( 30 );
		leader.type( 'a' );
		other.type( 'b' );
		await run( 300 );

		assert.deepStrictEqual(
			records.map( record => [ record.outcome, record.reason ] ),
			[ [ 'aborted', 'timeout' ] ]
		);
		assert.strictEqual( leader.holding, false );
		assert.strictEqual( other.holding, false );
		assert.strictEqual( leader.text(), other.text() );
		assert.strictEqual( leader.text().length, 2 );
	} );

	it( 'refuses a rebuilt document with different content', async () => {
		const room = uniqueRoom();
		const leader = client( room, {
			rebuiltOverride: doc => {
				const forged = new Y.Doc();
				Y.applyUpdateV2( forged, rebuild( doc ) );
				( forged.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 0, 'forged ' );
				return Y.encodeStateAsUpdateV2( forged );
			},
		} );
		const other = client( room );
		settle();
		leader.type( 'real' );
		leader.churn( 200 );
		await run( 100 );

		assert.deepStrictEqual(
			records.map( record => [ record.outcome, record.reason ] ),
			[ [ 'aborted', 'content_mismatch' ] ]
		);
		assert.ok( ! other.received.some( message => message.kind === 'replace' ) );
		assert.strictEqual( other.text(), 'real' );
		assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
	} );

	it( 'refuses a rebuilt document with structs that it cannot integrate', async () => {
		const room = uniqueRoom();
		const leader = client( room, {
			rebuiltOverride: doc => {
				// An item of another client whose earlier items are missing.
				const other = new Y.Doc();
				other.clientID = 777777;
				for ( let index = 0; index < 6; index++ ) {
					other.getText( 'extra' ).insert( index, 'x' );
				}
				const withoutStart = new Map( [ [ other.clientID, 5 ] ] );
				return Y.mergeUpdatesV2( [
					rebuild( doc ),
					Y.encodeStateAsUpdateV2( other, Y.encodeStateVector( withoutStart ) ),
				] );
			},
		} );
		const other = client( room );
		settle();
		leader.type( 'real' );
		leader.churn( 200 );
		await run( 100 );

		assert.deepStrictEqual(
			records.map( record => [ record.outcome, record.reason ] ),
			[ [ 'aborted', 'invalid_update' ] ]
		);
		assert.ok( ! other.received.some( message => message.kind === 'replace' ) );
		assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
	} );

	it( 'refuses a rebuilt document with the wrong generation', async () => {
		const room = uniqueRoom();
		const leader = client( room, {
			rebuiltOverride: doc => {
				const forged = new Y.Doc();
				Y.applyUpdateV2( forged, rebuild( doc ) );
				forged.getMap( 'state' ).set( 'generation', 7 );
				return Y.encodeStateAsUpdateV2( forged );
			},
		} );
		client( room );
		settle();
		leader.churn( 200 );
		await run( 100 );
		assert.deepStrictEqual(
			records.map( record => [ record.outcome, record.reason ] ),
			[ [ 'aborted', 'wrong_generation' ] ]
		);
	} );

	it( 'ignores a rebuilt document from a client that is not the leader', async () => {
		const room = uniqueRoom();
		const leader = client( room, { ignoreRebuild: true } );
		const other = client( room );
		settle();
		leader.churn( 200 );
		await run( 30 );
		const rotationId = (
			other.received.find( message => message.kind === 'hold' ) as { rotationId: number }
		 ).rotationId;
		const forged = new Y.Doc();
		Y.applyUpdateV2( forged, rebuild( other.doc ) );
		other.send(
			encodeClientRotationMessage( {
				kind: 'rebuilt',
				rotationId,
				update: Y.encodeStateAsUpdateV2( forged ),
			} )
		);
		settle();

		assert.ok( ! leader.received.some( message => message.kind === 'replace' ) );
		assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
		await run( 300 );
		assert.deepStrictEqual(
			records.map( record => [ record.outcome, record.reason ] ),
			[ [ 'aborted', 'timeout' ] ]
		);
	} );

	it( 'closes a connection that sends a malformed rotation message', () => {
		const room = uniqueRoom();
		for ( const payload of [
			// Unknown kind.
			Uint8Array.of( 20, 9 ),
			// Unknown capability.
			Uint8Array.of( 20, 0, 6, 1 ),
			// Unsynced edits without rotation.
			Uint8Array.of( 20, 0, 2, 1 ),
			// Trailing bytes.
			Uint8Array.of( 20, 1, 5, 0 ),
			// Rotation ID 0 for a rebuilt document, and for held.
			Uint8Array.of( 20, 2, 0, 1, 1 ),
			Uint8Array.of( 20, 1, 0 ),
			// Truncated update.
			Uint8Array.of( 20, 2, 1, 10, 1, 2 ),
		] ) {
			const target = client( room );
			settle();
			target.send( payload );
			assert.strictEqual( target.closedByServer, true, `payload ${ payload.join( ',' ) }` );
		}
	} );

	it( 'ignores rotation answers for another rotation', () => {
		const room = uniqueRoom();
		const first = client( room );
		settle();
		first.send( encodeClientRotationMessage( { kind: 'held', rotationId: 99 } ) );
		first.send(
			encodeClientRotationMessage( {
				kind: 'rebuilt',
				rotationId: 99,
				update: rebuild( first.doc ),
			} )
		);
		first.send( encodeClientRotationMessage( { kind: 'abort', rotationId: 99 } ) );
		settle();
		assert.strictEqual( first.closedByServer, false );
		assert.deepStrictEqual( records, [] );
		assert.strictEqual( getPostRoomGeneration( room ) ?? 0, 0 );
	} );

	it( 'gives a stale client the current document instead of merging its copy', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		settle();
		// A copy of the document before the rotation.
		const staleDoc = new Y.Doc();
		Y.applyUpdate( staleDoc, Y.encodeStateAsUpdate( first.doc ) );

		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );

		const stale = client( room, {}, staleDoc );
		settle();
		assert.deepStrictEqual(
			stale.received.map( message => message.kind ),
			[ 'hold', 'replace' ]
		);
		assert.strictEqual( generationOf( stale.doc ), 1 );
		assert.strictEqual( stale.text(), 'Hello' );
		assert.strictEqual( first.text(), 'Hello' );
		assert.strictEqual(
			( getPostRoomDoc( room ) as Y.Doc ).getMap( 'document' ).get( 'content' )?.toString(),
			'Hello'
		);
	} );

	it( 'rejects a client of unknown generation in a rotated room', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );

		const older = client( room, { hello: false }, new Y.Doc() );
		settle();
		assert.strictEqual( older.closedByServer, true );
		// Subscribing again would not help, so the client must not retry.
		assert.strictEqual( older.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.strictEqual( first.text(), 'Hello' );
	} );

	it( 'keeps the edits of a client that was offline during the rotation', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello world' );
		settle();
		// The offline tab edits the same paragraph as the online one.
		const offlineDoc = new Y.Doc();
		Y.applyUpdate( offlineDoc, Y.encodeStateAsUpdate( first.doc ) );
		( offlineDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' offline' );

		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		first.type( '!' );
		settle();

		const returning = client( room, { unsyncedEdits: true }, offlineDoc );
		settle();
		assert.deepStrictEqual(
			returning.received.map( message => message.kind ),
			[ 'hold', 'replace' ]
		);
		assert.strictEqual( returning.closedByServer, false );
		assert.strictEqual( first.text(), 'Hello offline world!' );
		assert.strictEqual( returning.text(), 'Hello offline world!' );
		assert.strictEqual( generationOf( returning.doc ), 1 );
	} );

	it( 'holds a stale client before it reads its edits, and the client keeps what it types meanwhile', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		settle();
		const offlineDoc = new Y.Doc();
		Y.applyUpdate( offlineDoc, Y.encodeStateAsUpdate( first.doc ) );
		( offlineDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' offline' );
		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		const rotations = records.length;

		const returning = client( room, { unsyncedEdits: true }, offlineDoc );
		// The client answers the hold, which the room ignores, and the
		// request for its edits. The replacement is on its way when it
		// types.
		returning.delayReplace = true;
		settle();
		assert.deepStrictEqual(
			returning.received.map( message => message.kind ),
			[ 'hold' ]
		);
		returning.type( ' typed' );
		settle();
		// The edit did not leave the client, so it is not in the room's
		// document yet.
		assert.strictEqual( first.text(), 'Hello offline' );

		returning.delayReplace = false;
		settle();
		assert.deepStrictEqual(
			returning.received.map( message => message.kind ),
			[ 'hold', 'replace' ]
		);
		assert.strictEqual( returning.closedByServer, false );
		assert.strictEqual( first.text(), 'Hello offline typed' );
		assert.strictEqual( returning.text(), 'Hello offline typed' );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		assert.strictEqual( records.length, rotations );
	} );

	it( 'holds a stale client without unsynced edits before it sends the current document', async () => {
		rotationSettings.bridgeMs = 0;
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		settle();
		const staleDoc = new Y.Doc();
		Y.applyUpdate( staleDoc, Y.encodeStateAsUpdate( first.doc ) );
		first.churn( 200 );
		await run( 100 );

		const stale = client( room, {}, staleDoc );
		settle();
		assert.deepStrictEqual(
			stale.received.map( message => message.kind ),
			[ 'hold', 'replace' ]
		);
		assert.strictEqual( stale.text(), 'Hello' );
	} );

	it( 'closes a stale client that never sends its edits, so that it subscribes again', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		settle();
		const offlineDoc = new Y.Doc();
		Y.applyUpdate( offlineDoc, Y.encodeStateAsUpdate( first.doc ) );
		first.churn( 200 );
		await run( 100 );

		// A frozen tab: it reads nothing that the server sends.
		const frozen = new Client( room, { unsyncedEdits: true }, offlineDoc );
		// It gets longer than a hold.
		await run( rotationSettings.timeoutMs + 50 );
		assert.strictEqual( frozen.closedByServer, false );
		await run( rotationSettings.staleClientTimeoutMs - rotationSettings.timeoutMs );
		assert.strictEqual( frozen.closedByServer, true );
		assert.notStrictEqual( frozen.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.strictEqual( first.text(), 'Hello' );
		frozen.disconnect();
	} );

	it( 'keeps an edit that left a client after the server sent it the new document', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		first.type( 'Hello' );
		settle();
		first.churn( 200 );
		// The server commits, but `replace` has not reached the second tab
		// when it undoes the hold and edits.
		second.delayReplace = true;
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		second.holding = false;
		second.type( ' late' );
		second.delayReplace = false;
		settle();

		assert.strictEqual( generationOf( second.doc ), 1 );
		assert.strictEqual( first.text(), 'Hello late' );
		assert.strictEqual( second.text(), 'Hello late' );
	} );

	it( 'keeps serving the room when a bridged message cannot be read', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		first.type( 'Hello' );
		settle();
		const offlineDoc = new Y.Doc();
		Y.applyUpdate( offlineDoc, Y.encodeStateAsUpdate( first.doc ) );
		first.churn( 200 );
		// The second tab has not read `replace` yet, so its connection is retired.
		second.delayReplace = true;
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );

		// A stale client whose step 2 cannot be read is closed for reload.
		const stale = client( room, { unsyncedEdits: true }, offlineDoc );
		assert.ok( stale.inboxHas( 'hold' ) );
		assert.doesNotThrow( () => stale.send( Uint8Array.of( 0, 1, 3, 99, 99, 99 ) ) );
		assert.strictEqual( stale.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );

		// A retired connection sends a truncated update, and one that Yjs
		// cannot decode.
		assert.doesNotThrow( () => second.send( Uint8Array.of( 0, 2, 5, 1 ) ) );
		assert.doesNotThrow( () => second.send( Uint8Array.of( 0, 2, 3, 99, 99, 99 ) ) );

		second.delayReplace = false;
		first.type( '!' );
		settle();
		assert.strictEqual( first.text(), 'Hello!' );
		assert.strictEqual( second.text(), 'Hello!' );
	} );

	it( 'logs dropped late updates once per connection, and closes a stale client with too large a backlog', async () => {
		const warnings: string[] = [];
		mock.method( console, 'warn', ( line: string ) => warnings.push( line ) );
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		first.type( 'Hello' );
		settle();
		const offlineDoc = new Y.Doc();
		Y.applyUpdate( offlineDoc, Y.encodeStateAsUpdate( first.doc ) );
		first.churn( 200 );
		second.delayReplace = true;
		await run( 100 );

		// The stale client waits for its step 2 to be read.
		const stale = client( room, { unsyncedEdits: true }, offlineDoc );
		assert.ok( stale.inboxHas( 'hold' ) );
		const large = new Uint8Array( 17 * 1024 * 1024 );
		large.set( [ 0, 2 ] );
		stale.send( large );
		assert.strictEqual( stale.closedByServer, false );
		stale.send( large );
		assert.strictEqual( stale.closedByServer, true );
		assert.ok( warnings.some( line => line.includes( 'stale_client_backlog_too_large' ) ) );

		// Updates that the room cannot read, from a retired connection.
		for ( let index = 0; index < 3; index++ ) {
			second.send( Uint8Array.of( 0, 2, 3, 99, 99, 99 ) );
		}
		const dropped = warnings.filter( line => line.includes( 'doc_rotation_late_update_dropped' ) );
		assert.strictEqual( dropped.length, 1 );
		mock.restoreAll();
	} );

	it( 'closes a stale client with unsynced edits that it cannot bridge, so the user can reload', async () => {
		rotationSettings.bridgeMs = 0;
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		settle();
		const offlineDoc = new Y.Doc();
		Y.applyUpdate( offlineDoc, Y.encodeStateAsUpdate( first.doc ) );
		( offlineDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' offline' );
		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );

		const withEdits = client( room, { unsyncedEdits: true }, offlineDoc );
		settle();
		assert.strictEqual( withEdits.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.deepStrictEqual( withEdits.received, [] );
		assert.strictEqual( withEdits.text(), 'Hello offline' );

		// Without unsynced edits, the client gets the current document.
		const staleDoc = new Y.Doc();
		Y.applyUpdate( staleDoc, Y.encodeStateAsUpdate( offlineDoc ) );
		const withoutEdits = client( room, {}, staleDoc );
		settle();
		assert.strictEqual( withoutEdits.closedByServer, false );
		assert.strictEqual( withoutEdits.text(), 'Hello' );
	} );

	it( 'sends a held client the updates it missed with the new document', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		settle();
		// The server sends `hold`, and the leader types before it reads it.
		await wait( 50 );
		assert.ok( first.inboxHas( 'hold' ) );
		first.type( ' world' );
		await run( 100 );

		const replaceOf = ( each: Client ) =>
			each.received.find( message => message.kind === 'replace' ) as Extract<
				ServerRotationMessage,
				{ kind: 'replace' }
			>;
		// The leader got every update.
		assert.strictEqual( replaceOf( first ).missed, null );
		const missed = replaceOf( second ).missed;
		assert.ok( missed );
		const missedText = Y.decodeUpdate( missed )
			.structs.flatMap(
				struct => ( ( struct as Y.Item ).content?.getContent?.() ?? [] ) as unknown[]
			)
			.join( '' );
		assert.strictEqual( missedText, ' world' );
		assert.strictEqual( second.text(), 'Hello world' );
	} );

	it( 'sends no missed updates when nothing changed during the hold, and a deletion when one did', async () => {
		const replaceOf = ( each: Client ) =>
			each.received.find( message => message.kind === 'replace' ) as Extract<
				ServerRotationMessage,
				{ kind: 'replace' }
			>;
		const quiet = uniqueRoom();
		const first = client( quiet );
		const second = client( quiet );
		first.type( 'Hello' );
		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( replaceOf( second ).missed, null );

		// A deletion leaves the state vector as it was.
		const busy = uniqueRoom();
		const leader = client( busy );
		const other = client( busy );
		leader.type( 'Hello world' );
		leader.churn( 200 );
		settle();
		await wait( 50 );
		assert.ok( leader.inboxHas( 'hold' ) );
		( leader.doc.getMap( 'document' ).get( 'content' ) as Y.Text ).delete( 5, 6 );
		await run( 100 );
		assert.ok( replaceOf( other ).missed );
		assert.strictEqual( other.text(), 'Hello' );
	} );

	it( 'lets the previous document be collected after a rotation', async context => {
		// As the server and the room workers do: y-websocket-server then
		// deletes a document when its last connection leaves.
		setPersistence( new NoopPersistenceProvider() );
		context.after( () => setPersistence( null ) );
		rotationSettings.bridgeMs = 50;
		const room = uniqueRoom();
		const first = client( room );
		client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		settle();
		// The root TypeScript config targets ES6, which has no WeakRef type.
		const { WeakRef: Ref } = globalThis as unknown as {
			WeakRef: new ( target: Y.Doc ) => { deref: () => Y.Doc | undefined };
		};
		const previous = new Ref( getPostRoomDoc( room ) as Y.Doc );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		// Nothing in the room holds the previous document. The bridge has its own copy.
		await run( 100 );
		// The test script runs Node with --expose-gc.
		const gc = ( globalThis as { gc?: () => void } ).gc;
		assert.ok( gc, 'Run the tests with --expose-gc' );
		gc();
		await wait( 0 );
		gc();
		// Not `strictEqual`, which would print the whole document.
		assert.ok( previous.deref() === undefined, 'The previous document is still referenced' );
		first.type( '!' );
		settle();
		assert.strictEqual( first.text(), 'Hello!' );
	} );

	it( 'keeps the document of a rotated room after every client left', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		settle();
		// The persisted document, from before the rotation.
		const persisted = new Y.Doc();
		Y.applyUpdate( persisted, Y.encodeStateAsUpdate( first.doc ) );
		first.churn( 200 );
		await run( 100 );
		first.type( ' unsaved' );
		settle();
		first.disconnect();
		clients.delete( first );

		const next = client( room, {}, persisted );
		settle();
		assert.strictEqual( generationOf( next.doc ), 1 );
		assert.strictEqual( next.text(), 'Hello unsaved' );
	} );

	it( 'does not let a client that lies about its generation disconnect or replace others', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		const generationId = generationIdOf( first.doc );
		assert.ok( generationId > 0 );
		const before = [ first.received.length, second.received.length ];

		for ( const [ generation, id ] of [
			[ 5, 3 ],
			[ 0, 0 ],
			[ 1, generationId + 1 ],
		] ) {
			const liar = new Y.Doc();
			liar.getMap( 'document' ).set( 'content', new Y.Text( 'Lies' ) );
			liar.getMap( 'state' ).set( 'generation', generation );
			liar.getMap( 'state' ).set( 'generationId', id );
			const lying = client( room, {}, liar );
			settle();
			if ( generation === 0 ) {
				// It claims the document before the rotation, whose edits the
				// room carries over, but not the generation keys it set.
				assert.strictEqual( lying.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
			} else {
				assert.strictEqual( lying.text(), 'Hello', `${ generation }:${ id }` );
			}
		}

		assert.strictEqual( first.closedByServer, false );
		assert.strictEqual( second.closedByServer, false );
		assert.deepStrictEqual( [ first.received.length, second.received.length ], before );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		assert.strictEqual( first.text(), 'Hello' );
		assert.strictEqual( second.text(), 'Hello' );
	} );

	it( 'refuses a sync update that changes the generation keys, and leaves the room document as it was', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const other = client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		await run( 100 );
		const generationId = generationIdOf( first.doc );
		const roomDoc = () => getPostRoomDoc( room ) as Y.Doc;

		for ( const change of [
			( doc: Y.Doc ) => doc.getMap( 'state' ).set( 'generation', 0 ),
			( doc: Y.Doc ) => doc.getMap( 'state' ).set( 'generationId', 1 ),
			( doc: Y.Doc ) => doc.getMap( 'state' ).delete( 'generation' ),
		] ) {
			const attacker = client( room );
			settle();
			assert.strictEqual( attacker.text(), 'Hello' );
			change( attacker.doc );
			settle();
			assert.strictEqual( attacker.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
			assert.strictEqual( generationOf( roomDoc() ), 1 );
			assert.strictEqual( generationIdOf( roomDoc() ), generationId );
			assert.strictEqual( generationOf( other.doc ), 1 );
			assert.strictEqual( generationIdOf( other.doc ), generationId );
		}
		assert.strictEqual( other.closedByServer, false );

		// Other state keys stay editable.
		first.doc.getMap( 'state' ).set( 'savedAt', 1 );
		settle();
		assert.strictEqual( first.closedByServer, false );
		assert.strictEqual( other.doc.getMap( 'state' ).get( 'savedAt' ), 1 );
	} );

	it( 'checks a long chain of items from two clients quickly, without ending the room worker', () => {
		const room = uniqueRoom();
		const first = client( room );
		const other = client( room );
		first.type( 'Hello' );
		settle();

		// Each character follows the one before it, written by the other
		// client, so no two of them merge.
		const crafted = new Y.Doc();
		Y.applyUpdate( crafted, Y.encodeStateAsUpdate( first.doc ) );
		const before = Y.encodeStateVector( crafted );
		const content = crafted.getMap( 'document' ).get( 'content' ) as Y.Text;
		for ( let index = 0; index < 50_000; index++ ) {
			crafted.clientID = 1_000_000 + ( index % 2 );
			content.insert( content.length, 'x' );
		}
		const startTime = performance.now();
		first.send( syncMessage( 2, Y.encodeStateAsUpdate( crafted, before ) ) );
		const elapsed = performance.now() - startTime;
		settle();

		assert.ok( elapsed < 1000, `took ${ Math.round( elapsed ) } ms` );
		assert.strictEqual( first.closedByServer, false );
		assert.strictEqual( other.text().length, 'Hello'.length + 50_000 );
	} );

	it( 'applies a large paste', () => {
		const room = uniqueRoom();
		const first = client( room );
		const other = client( room );
		first.type( 'Hello' );
		settle();
		first.type( 'pasted '.repeat( 150_000 ) );
		settle();
		assert.strictEqual( first.closedByServer, false );
		assert.strictEqual( other.text(), first.text() );
	} );

	/**
	 * A user's tab sleeps through a rotation. The other user works on, saves
	 * and leaves, and the empty room expires. Returns the sleeping tab and
	 * the saved document.
	 */
	async function sleepThroughRotation(
		room: string
	): Promise< { sleeper: Client; saved: Y.Doc } > {
		const sleeper = client( room );
		const worker = client( room );
		sleeper.type( 'Hello' );
		settle();
		sleeper.disconnect();
		worker.churn( 200 );
		await run( 100 );
		assert.strictEqual( generationOf( worker.doc ), 1 );
		worker.type( ' and an hour of work' );
		settle();
		worker.disconnect();
		clients.delete( worker );
		deleteAllPostRoomsForTests();
		const saved = new Y.Doc();
		Y.applyUpdate( saved, Y.encodeStateAsUpdate( worker.doc ) );
		return { sleeper, saved };
	}

	it( 'moves a room that lost its state to a newer document that a tab loaded, once', async () => {
		const room = uniqueRoom();
		const { sleeper, saved } = await sleepThroughRotation( room );
		// The sleeping tab wakes first, and another tab opens the post.
		sleeper.connect();
		settle();
		const reader = client( room );
		settle();
		assert.strictEqual( reader.text(), 'Hello' );
		// Then the other user opens the post, which has the saved document.
		const reopened = client( room, {}, saved );
		settle();

		assert.strictEqual( reopened.closedByServer, false );
		assert.ok( reopened.text().endsWith( ' and an hour of work' ), reopened.text() );
		assert.strictEqual( generationOf( getPostRoomDoc( room ) as Y.Doc ), 1 );
		// The sleeping tab edited the older document, and keeps that until
		// the user reloads.
		assert.strictEqual( sleeper.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.strictEqual( sleeper.text(), 'Hello' );
		// The reader gets the newer document.
		assert.strictEqual( reader.closedByServer, false );
		assert.deepStrictEqual(
			reader.received.slice( -2 ).map( message => message.kind ),
			[ 'hold', 'replace' ]
		);
		// Another client with a higher generation cannot move the room again.
		const newer = new Y.Doc();
		newer.getMap( 'document' ).set( 'content', new Y.Text( 'Other' ) );
		newer.getMap( 'state' ).set( 'generation', 5 );
		const claimant = client( room, {}, newer );
		settle();
		assert.strictEqual( generationOf( getPostRoomDoc( room ) as Y.Doc ), 1 );
		assert.strictEqual( reopened.closedByServer, false );
		assert.strictEqual( reader.closedByServer, false );
		assert.strictEqual( claimant.text(), reopened.text() );

		// The reader edits it with the others.
		reader.type( ' and more' );
		settle();
		assert.ok( reopened.text().endsWith( ' and an hour of work and more' ), reopened.text() );
		assert.strictEqual( reader.text(), reopened.text() );
	} );

	it( 'does not move a room that a client edited to a newer document', async () => {
		const room = uniqueRoom();
		const { sleeper, saved } = await sleepThroughRotation( room );
		sleeper.connect();
		settle();
		const typist = client( room );
		settle();
		typist.type( ' typed' );
		settle();
		const reopened = client( room, {}, saved );
		settle();

		// The newer tab gets the room's document, as it did not edit.
		assert.strictEqual( generationOf( getPostRoomDoc( room ) as Y.Doc ), 0 );
		assert.strictEqual( typist.closedByServer, false );
		assert.strictEqual( sleeper.closedByServer, false );
		assert.strictEqual( reopened.text(), 'Hello typed' );
	} );

	it( 'does not let a tab with a higher generation move a room after the room rotated', async () => {
		const room = uniqueRoom();
		const first = client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		await run( 100 );
		assert.strictEqual( generationOf( first.doc ), 1 );
		const generationId = generationIdOf( first.doc );

		const newer = new Y.Doc();
		newer.getMap( 'document' ).set( 'content', new Y.Text( 'Other' ) );
		newer.getMap( 'state' ).set( 'generation', 5 );
		const claimant = client( room, {}, newer );
		settle();

		assert.strictEqual( generationOf( getPostRoomDoc( room ) as Y.Doc ), 1 );
		assert.strictEqual( generationIdOf( getPostRoomDoc( room ) as Y.Doc ), generationId );
		assert.strictEqual( first.closedByServer, false );
		assert.ok( first.text().startsWith( 'Hello' ) );
		assert.strictEqual( claimant.text(), first.text() );
	} );

	it( 'converges after a restart without losing edits', async () => {
		const room = uniqueRoom();
		const first = client( room );
		const second = client( room );
		first.type( 'Hello' );
		first.churn( 200 );
		await run( 100 );
		first.type( ' one' );
		second.type( ' two' );
		settle();
		first.disconnect();
		second.disconnect();

		// The server restarts. Both tabs edit meanwhile, and come back.
		deleteAllPostRoomsForTests();
		first.type( ' three' );
		second.type( ' four' );
		first.connect();
		second.connect();
		settle();
		assert.strictEqual( first.closedByServer, false );
		assert.strictEqual( second.closedByServer, false );
		assert.strictEqual( first.text(), second.text() );
		for ( const part of [ ' one', ' two', ' three', ' four' ] ) {
			assert.ok( first.text().includes( part ), first.text() );
		}
	} );

	it( 'keeps the edits of a tab that got the new document just before a restart, until the user reloads', async () => {
		const room = uniqueRoom();
		const replaced = client( room );
		const behind = client( room );
		replaced.type( 'Hello' );
		replaced.churn( 200 );
		// The restart takes the second tab's `replace` with it.
		behind.delayReplace = true;
		await run( 100 );
		replaced.type( ' after' );
		settle();
		replaced.disconnect();
		behind.disconnect();
		behind.delayReplace = false;
		clients.delete( behind );

		deleteAllPostRoomsForTests();
		// The tab of the older generation arrives first.
		const returning = client( room, {}, behind.doc );
		settle();
		returning.type( ' before' );
		settle();
		replaced.connect();
		settle();

		// The room keeps its document and the edit made on it. The other tab
		// keeps its edit until the user reloads.
		assert.strictEqual( replaced.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.strictEqual( replaced.text(), 'Hello after' );
		assert.strictEqual( returning.closedByServer, false );
		assert.strictEqual( returning.text(), 'Hello before' );
	} );

	it( 'closes a tab with another document of the same generation, instead of merging them', async () => {
		const room = uniqueRoom();
		const tab = client( room );
		tab.type( 'Hello' );
		settle();
		const persisted = new Y.Doc();
		Y.applyUpdate( persisted, Y.encodeStateAsUpdate( tab.doc ) );
		tab.churn( 200 );
		await run( 100 );
		assert.strictEqual( generationOf( tab.doc ), 1 );
		tab.type( ' from A' );
		settle();
		tab.disconnect();

		// The server restarts. Another tab loads the persisted document, and
		// the room rotates it to another generation 1.
		deleteAllPostRoomsForTests();
		const other = client( room, {}, persisted );
		other.churn( 200 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 1 );
		other.type( ' from C' );
		settle();

		tab.connect();
		settle();
		assert.strictEqual( tab.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.strictEqual( tab.text(), 'Hello from A' );
		assert.strictEqual( other.text(), 'Hello from C' );

		// Also when the room rotated again, and bridges its generation 1.
		// The first check records the size, and the room rotates once the
		// document doubled since.
		other.churn( 200 );
		await run( 50 );
		other.churn( 600 );
		await run( 100 );
		assert.strictEqual( getPostRoomGeneration( room ), 2 );
		const received = tab.received.length;
		tab.connect();
		settle();
		assert.strictEqual( tab.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
		assert.strictEqual( tab.received.length, received );
		assert.strictEqual( tab.text(), 'Hello from A' );
		assert.strictEqual( other.text(), 'Hello from C' );
	} );

	describe( 'a tab that comes back after a rotation it missed', () => {
		type Replace = Extract< ServerRotationMessage, { kind: 'replace' } >;
		const replaceOf = ( each: Client ) =>
			each.received.find( ( message ): message is Replace => message.kind === 'replace' );
		const copyOf = ( doc: Y.Doc ): Y.Doc => {
			const copy = new Y.Doc();
			Y.applyUpdate( copy, Y.encodeStateAsUpdate( doc ) );
			return copy;
		};
		const textOf = ( doc: Y.Doc, key: string ) =>
			( doc.getMap( 'document' ).get( key ) as Y.Text | undefined )?.toJSON();
		const recordOf = ( doc: Y.Doc ) => doc.getMap( 'document' ).toJSON();
		const count = ( text: string, part: string ) => text.split( part ).length - 1;

		it( 'gets the updates it missed and a replacement with the same content, so its history can move', async () => {
			const room = uniqueRoom();
			const first = client( room );
			first.type( 'Hello world' );
			first.doc.getMap( 'document' ).set( 'title', 'Draft' );
			settle();
			const typistDoc = copyOf( first.doc );
			const otherDoc = copyOf( first.doc );
			// The typist edits offline.
			( typistDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' offline' );
			typistDoc.getMap( 'document' ).set( 'subtitle', 'Mine' );
			// The others edit before the rotation: an insert, a deletion and a new value.
			const content = first.doc.getMap( 'document' ).get( 'content' ) as Y.Text;
			first.doc.transact( () => {
				content.insert( 0, 'Big ' );
				content.delete( content.length - 5, 5 );
				first.doc.getMap( 'document' ).set( 'title', 'Final' );
			} );
			first.churn( 200 );
			await run( 100 );
			assert.strictEqual( getPostRoomGeneration( room ), 1 );
			// And after it.
			first.type( '!' );
			settle();
			// Another stale tab comes back first, so the bridge carried its edit too.
			( otherDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 0, 'Other ' );
			const other = client( room, { unsyncedEdits: true }, otherDoc );
			settle();
			assert.ok( replaceOf( other )?.missed );

			const typistBefore = Y.encodeStateAsUpdate( typistDoc );
			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			const replace = replaceOf( typist );
			assert.ok( replace?.missed, 'The typist gets the updates it missed' );
			// Only what it did not have, after its sync step 1.
			const bridge = getPostRoomBridgeForTests( room );
			assert.ok( bridge );
			assert.ok( replace.missed.byteLength < Y.encodeStateAsUpdate( bridge.oldDoc ).byteLength );
			// What Gutenberg does: the missed updates on its document, which
			// then has the replacement's content.
			const caughtUp = new Y.Doc();
			Y.applyUpdate( caughtUp, typistBefore );
			Y.applyUpdate( caughtUp, replace.missed );
			const replacement = new Y.Doc();
			Y.applyUpdateV2( replacement, replace.update );
			assert.deepStrictEqual( recordOf( replacement ), recordOf( caughtUp ) );
			assert.strictEqual( generationOf( replacement ), 1 );
			// The replacement has no edit made after the rotation. Sync brings it.
			assert.strictEqual( count( textOf( replacement, 'content' ) ?? '', '!' ), 0 );

			const roomDoc = getPostRoomDoc( room ) as Y.Doc;
			for ( const each of [ first, other, typist ] ) {
				assert.deepStrictEqual( recordOf( each.doc ), recordOf( roomDoc ) );
			}
			const text = first.text();
			for ( const part of [ 'Big ', ' offline', 'Other ', '!' ] ) {
				assert.strictEqual( count( text, part ), 1, `${ part } once in ${ text }` );
			}
			assert.strictEqual( count( text, 'world' ), 0 );
			assert.strictEqual( roomDoc.getMap( 'document' ).get( 'title' ), 'Final' );
			assert.strictEqual( roomDoc.getMap( 'document' ).get( 'subtitle' ), 'Mine' );
		} );

		it( 'merges a carried-over edit by Yjs rules, next to the edits made after the rotation', async () => {
			const room = uniqueRoom();
			const first = client( room );
			first.type( 'Hello world' );
			settle();
			const typistDoc = copyOf( first.doc );
			( typistDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, 'A' );
			first.churn( 200 );
			await run( 100 );
			// Someone types at the same place after the rotation, with a lower
			// client ID than the bridge's. The new document has no items of
			// this tab yet, so it can take another ID.
			first.doc.clientID = 1;
			( first.doc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, 'B' );
			settle();

			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			// Both inserts follow the same item, and Yjs puts the one with the
			// lower client ID first. The bridge used to insert right after the
			// same text on the room's document, which gave 'HelloAB world'.
			assert.strictEqual( first.text(), 'HelloBA world' );
			assert.strictEqual( typist.text(), 'HelloBA world' );
		} );

		it( 'drops an edit inside a value that someone deleted after the rotation', async () => {
			const room = uniqueRoom();
			const first = client( room );
			first.type( 'Hello' );
			first.doc.getMap( 'document' ).set( 'note', new Y.Text( 'Note' ) );
			settle();
			const typistDoc = copyOf( first.doc );
			( typistDoc.getMap( 'document' ).get( 'note' ) as Y.Text ).insert( 4, ' offline' );
			( typistDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' kept' );
			first.churn( 200 );
			await run( 100 );
			first.doc.getMap( 'document' ).delete( 'note' );
			settle();

			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			assert.ok( replaceOf( typist )?.missed );
			const roomDoc = getPostRoomDoc( room ) as Y.Doc;
			assert.strictEqual( roomDoc.getMap( 'document' ).has( 'note' ), false );
			assert.strictEqual( typist.doc.getMap( 'document' ).has( 'note' ), false );
			assert.strictEqual( first.text(), 'Hello kept' );
			assert.strictEqual( typist.text(), 'Hello kept' );
			assert.strictEqual( roomDoc.store.pendingStructs, null );
		} );

		it( 'leaves the room document as it was when a carried-over edit is too large', async () => {
			const room = uniqueRoom();
			const first = client( room );
			first.type( 'keep REMOVED keep' );
			first.doc.getMap( 'document' ).set( 'title', 'Old' );
			settle();
			const typistDoc = copyOf( first.doc );
			// Offline: the same deletion, and more changes than the bridge carries.
			typistDoc.transact( () => {
				( typistDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).delete( 5, 8 );
				typistDoc.getMap( 'document' ).set( 'title', 'Typist' );
				const many = typistDoc.getMap( 'many' );
				for ( let key = 0; key < 5_001; key++ ) {
					many.set( `k${ key }`, key );
				}
			} );
			first.churn( 200 );
			await run( 100 );
			// After the rotation, someone deletes the same text and sets the title.
			( first.doc.getMap( 'document' ).get( 'content' ) as Y.Text ).delete( 5, 8 );
			first.doc.getMap( 'document' ).set( 'title', 'New' );
			settle();
			const roomDoc = getPostRoomDoc( room ) as Y.Doc;
			const before = recordOf( roomDoc );

			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			assert.strictEqual( typist.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
			assert.deepStrictEqual( recordOf( roomDoc ), before );
			assert.strictEqual( first.text(), 'keep keep' );
			assert.strictEqual( roomDoc.getMap( 'document' ).get( 'title' ), 'New' );
			// The shadow has items for the part that was undone, which the room's
			// document does not, so the bridge carries no more edits.
			assert.strictEqual( getPostRoomBridgeForTests( room ), null );
		} );

		it( 'gets the current document without history once the bridge could not carry an edit', async () => {
			const room = uniqueRoom();
			const first = client( room );
			const second = client( room );
			first.type( 'Hello' );
			settle();
			const typistDoc = copyOf( first.doc );
			( typistDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' offline' );
			first.churn( 200 );
			second.delayReplace = true;
			await run( 100 );
			assert.strictEqual( getPostRoomGeneration( room ), 1 );
			assert.strictEqual( getPostRoomBridgeForTests( room )?.inStep, true );
			// A late edit that the bridge cannot carry: formatting.
			second.holding = false;
			( second.doc.getMap( 'document' ).get( 'content' ) as Y.Text ).format( 0, 2, {
				bold: true,
			} );
			assert.strictEqual( getPostRoomBridgeForTests( room )?.inStep, false );
			second.delayReplace = false;
			settle();

			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			const replace = replaceOf( typist );
			assert.ok( replace );
			assert.strictEqual( replace.missed, null );
			assert.strictEqual( typist.text(), 'Hello offline' );
			assert.strictEqual( first.text(), 'Hello offline' );
		} );

		it( 'refuses a carried-over edit that changes the generation keys', async () => {
			const room = uniqueRoom();
			const first = client( room );
			first.type( 'Hello' );
			settle();
			const typistDoc = copyOf( first.doc );
			typistDoc.getMap( 'state' ).set( 'generationId', 7 );
			first.churn( 200 );
			await run( 100 );
			const roomDoc = getPostRoomDoc( room ) as Y.Doc;
			const generationId = generationIdOf( roomDoc );
			const shadowBefore = Y.encodeStateVector(
				getPostRoomBridgeForTests( room )?.shadow as Y.Doc
			);

			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			assert.strictEqual( typist.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
			assert.strictEqual( generationIdOf( roomDoc ), generationId );
			assert.deepStrictEqual(
				Y.encodeStateVector( getPostRoomBridgeForTests( room )?.shadow as Y.Doc ),
				shadowBefore
			);
		} );

		it( 'does not let a change of the shadow write the generation keys of the room document', async context => {
			const room = uniqueRoom();
			const first = client( room );
			first.type( 'Hello' );
			settle();
			const typistDoc = copyOf( first.doc );
			( typistDoc.getMap( 'document' ).get( 'content' ) as Y.Text ).insert( 5, ' offline' );
			first.churn( 200 );
			await run( 100 );
			const roomDoc = getPostRoomDoc( room ) as Y.Doc;
			const generationId = generationIdOf( roomDoc );
			// A bridge that would write them, which today's bridge refuses earlier.
			const shadow = getPostRoomBridgeForTests( room )?.shadow as Y.Doc;
			const apply = mock.method( GenerationBridge.prototype, 'apply', () =>
				shadow.getMap( 'state' ).set( 'generationId', 7 )
			);
			context.after( () => apply.mock.restore() );

			const typist = client( room, { unsyncedEdits: true }, typistDoc );
			settle();
			assert.strictEqual( generationIdOf( roomDoc ), generationId );
			assert.strictEqual( typist.closeCode, ROOM_DOCUMENT_REPLACED_CLOSE_CODE );
			assert.strictEqual( getPostRoomBridgeForTests( room ), null );
			assert.strictEqual( shadow.isDestroyed, true );
		} );

		it( 'keeps the documents of one previous generation at most, by default', () => {
			assert.strictEqual( defaults.bridgeMs, 300_000 );
			assert.ok( defaults.bridgeMs <= defaults.cooldownMs );
		} );

		it( 'releases the bridge documents when the window ends, at the next rotation and when the room closes', async () => {
			const bridgeOf = ( room: string ) => {
				const bridge = getPostRoomBridgeForTests( room );
				assert.ok( bridge );
				return bridge;
			};
			// The window ends.
			rotationSettings.bridgeMs = 100;
			const ending = uniqueRoom();
			const first = client( ending );
			first.type( 'Hello' );
			first.churn( 200 );
			await run( 50 );
			const ended = bridgeOf( ending );
			await run( 100 );
			assert.strictEqual( getPostRoomBridgeForTests( ending ), null );
			assert.ok( ended.oldDoc.isDestroyed && ended.shadow.isDestroyed );

			// The room rotates again.
			rotationSettings.bridgeMs = defaults.bridgeMs;
			const rotating = uniqueRoom();
			const second = client( rotating );
			second.type( 'Hello' );
			second.churn( 200 );
			await run( 50 );
			const previous = bridgeOf( rotating );
			second.churn( 200 );
			await run( 50 );
			second.churn( 600 );
			await run( 100 );
			assert.strictEqual( getPostRoomGeneration( rotating ), 2 );
			assert.notStrictEqual( bridgeOf( rotating ).shadow, previous.shadow );
			assert.ok( previous.oldDoc.isDestroyed && previous.shadow.isDestroyed );

			// The room closes.
			const current = bridgeOf( rotating );
			second.disconnect();
			clients.delete( second );
			deleteAllPostRoomsForTests();
			assert.ok( current.oldDoc.isDestroyed && current.shadow.isDestroyed );
		} );
	} );

	it( 'waits for the cooldown after a failed attempt', async () => {
		rotationSettings.cooldownMs = 400;
		const room = uniqueRoom();
		const leader = client( room, { ignoreRebuild: true } );
		client( room );
		settle();
		leader.churn( 200 );
		await run( 300 );
		assert.deepStrictEqual(
			records.map( record => record.outcome ),
			[ 'aborted' ]
		);
		leader.churn( 50 );
		await run( 150 );
		assert.strictEqual( records.length, 1 );
	} );
} );
