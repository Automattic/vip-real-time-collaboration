import assert from 'node:assert';
import { describe, it } from 'node:test';
import * as Y from 'yjs';

import { BridgeError, GenerationBridge } from './generation-bridge';

type Block = Y.Map< unknown >;

function block( content: string, extra: Record< string, unknown > = {} ): Block {
	return new Y.Map< unknown >( [
		[ 'name', 'core/paragraph' ],
		[ 'content', new Y.Text( content ) ],
		...Object.entries( extra ),
	] );
}

function blocksOf( doc: Y.Doc ): Y.Array< Block > {
	return doc.getMap( 'document' ).get( 'blocks' ) as Y.Array< Block >;
}

function textOf( doc: Y.Doc, index: number ): Y.Text {
	return blocksOf( doc ).get( index ).get( 'content' ) as Y.Text;
}

function createDoc( texts: string[] ): Y.Doc {
	const doc = new Y.Doc();
	const record = doc.getMap( 'document' );
	record.set( 'title', new Y.Text( 'Title' ) );
	record.set( 'blocks', new Y.Array< Block >() );
	blocksOf( doc ).push( texts.map( text => block( text ) ) );
	doc.getMap( 'state' ).set( 'generation', 0 );
	return doc;
}

/** Copy a value with new IDs, as a rotation does. */
function copyValue( value: unknown ): unknown {
	if ( value instanceof Y.Map ) {
		const copy = new Y.Map< unknown >();
		value.forEach( ( child, key ) => copy.set( key, copyValue( child ) ) );
		return copy;
	}
	if ( value instanceof Y.Array ) {
		const copy = new Y.Array< unknown >();
		copy.push( value.toArray().map( copyValue ) );
		return copy;
	}
	if ( value instanceof Y.Text ) {
		return new Y.Text( value.toJSON() );
	}
	return value;
}

/** A document with the same content and new IDs. */
function rebuild( doc: Y.Doc ): Y.Doc {
	const rebuilt = new Y.Doc();
	rebuilt.transact( () => {
		doc
			.getMap( 'document' )
			.forEach( ( value, key ) => rebuilt.getMap( 'document' ).set( key, copyValue( value ) ) );
		rebuilt.getMap( 'state' ).set( 'generation', 1 );
	} );
	// Like the server, the new document starts from the rebuilt update.
	const server = new Y.Doc();
	Y.applyUpdateV2( server, Y.encodeStateAsUpdateV2( rebuilt ) );
	return server;
}

function copyOf( doc: Y.Doc ): Y.Doc {
	const copy = new Y.Doc();
	Y.applyUpdate( copy, Y.encodeStateAsUpdate( doc ) );
	return copy;
}

/** What a client of the old generation sends in reply to the bridge's sync step 1. */
function offlineUpdate( client: Y.Doc, bridge: GenerationBridge ): Uint8Array {
	return Y.encodeStateAsUpdate( client, bridge.stateVector() );
}

function contentOf( doc: Y.Doc ): unknown {
	return doc.getMap( 'document' ).toJSON();
}

describe( 'generation bridge', () => {
	it( 'keeps an offline edit and a concurrent edit of the same paragraph', () => {
		const server = createDoc( [ 'Hello world' ] );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );

		textOf( newDoc, 0 ).insert( 0, 'Big ' );
		textOf( offline, 0 ).insert( 5, ' there' );
		textOf( offline, 0 ).delete( 0, 1 );
		bridge.apply( offlineUpdate( offline, bridge ) );

		assert.strictEqual( textOf( newDoc, 0 ).toJSON(), 'Big ello there world' );
	} );

	it( 'refuses an update too large to carry over, quickly, and leaves the new document as it was', () => {
		for ( const change of [ 'insert', 'delete' ] ) {
			// A paragraph of many separate items, as after long editing.
			const server = createDoc( [ '' ] );
			server.transact( () => {
				for ( let index = 0; index < 50_000; index++ ) {
					textOf( server, 0 ).insert( 0, 'a' );
				}
			} );
			const offline = copyOf( server );
			const newDoc = rebuild( server );
			const before = textOf( newDoc, 0 ).toJSON();
			const bridge = new GenerationBridge( server, newDoc, 0, 0 );
			const text = textOf( offline, 0 );
			offline.transact( () => {
				for ( let index = 0; index < 20_000; index++ ) {
					const at = ( index * 7919 ) % ( text.length - 1 );
					if ( change === 'insert' ) {
						text.insert( at, 'x' );
					} else {
						text.delete( at, 1 );
					}
				}
			} );

			const start = performance.now();
			assert.throws( () => bridge.apply( offlineUpdate( offline, bridge ) ), BridgeError, change );
			const elapsed = performance.now() - start;
			assert.ok( elapsed < 1000, `${ change } took ${ Math.round( elapsed ) } ms` );
			assert.strictEqual( textOf( newDoc, 0 ).toJSON(), before, change );
		}
	} );

	it( 'keeps a deleted range deleted when the new document changed around it', () => {
		const server = createDoc( [ 'Hello world' ] );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );

		textOf( newDoc, 0 ).insert( 11, '!' );
		textOf( newDoc, 0 ).delete( 0, 1 );
		textOf( offline, 0 ).delete( 5, 6 );
		bridge.apply( offlineUpdate( offline, bridge ) );

		assert.strictEqual( textOf( newDoc, 0 ).toJSON(), 'ello!' );
	} );

	it( 'moves a new block, and later edits inside it', () => {
		const server = createDoc( [ 'First', 'Second' ] );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );

		blocksOf( offline ).insert( 1, [ block( 'Middle', { align: 'left' } ) ] );
		bridge.apply( offlineUpdate( offline, bridge ) );
		const vector = Y.encodeStateVector( offline );
		textOf( offline, 1 ).insert( 6, ' block' );
		blocksOf( offline ).get( 1 ).set( 'align', 'right' );
		bridge.apply( Y.encodeStateAsUpdate( offline, vector ) );

		assert.deepStrictEqual( contentOf( newDoc ), contentOf( offline ) );
		// The copy belongs to the new document, so peers of the new generation can edit it.
		textOf( newDoc, 1 ).insert( 0, '> ' );
		assert.strictEqual( textOf( newDoc, 1 ).toJSON(), '> Middle block' );
	} );

	it( 'deletes blocks and map values, but not a value set again on the new document', () => {
		const server = createDoc( [ 'First', 'Second', 'Third' ] );
		blocksOf( server ).get( 0 ).set( 'align', 'left' );
		blocksOf( server ).get( 2 ).set( 'align', 'left' );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );

		blocksOf( newDoc ).get( 2 ).set( 'align', 'center' );
		blocksOf( offline ).delete( 1, 1 );
		blocksOf( offline ).get( 0 ).delete( 'align' );
		blocksOf( offline ).get( 1 ).delete( 'align' );
		bridge.apply( offlineUpdate( offline, bridge ) );

		const blocks = blocksOf( newDoc ).toJSON() as Array< Record< string, unknown > >;
		assert.deepStrictEqual(
			blocks.map( value => [ value.content, value.align ] ),
			[
				[ 'First', undefined ],
				[ 'Third', 'center' ],
			]
		);
	} );

	it( 'loses an insert into a block that the new document deleted, as Yjs does', () => {
		const server = createDoc( [ 'First', 'Second' ] );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );

		blocksOf( newDoc ).delete( 1, 1 );
		textOf( offline, 1 ).insert( 0, 'Edited ' );
		bridge.apply( offlineUpdate( offline, bridge ) );

		assert.deepStrictEqual(
			blocksOf( newDoc )
				.toArray()
				.map( value => ( value.get( 'content' ) as Y.Text ).toJSON() ),
			[ 'First' ]
		);
	} );

	it( 'refuses formatting before it changes the new document', () => {
		const server = createDoc( [ 'Hello' ] );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );
		const before = Y.encodeStateVector( newDoc );

		textOf( offline, 0 ).insert( 5, ' bold', { bold: true } );
		assert.throws( () => bridge.apply( offlineUpdate( offline, bridge ) ), BridgeError );
		assert.deepStrictEqual( Y.encodeStateVector( newDoc ), before );
	} );

	it( 'refuses an update that misses updates it depends on', () => {
		const server = createDoc( [ 'Hello' ] );
		const offline = copyOf( server );
		const newDoc = rebuild( server );
		const bridge = new GenerationBridge( server, newDoc, 0, 0 );

		textOf( offline, 0 ).insert( 5, ' one' );
		const vector = Y.encodeStateVector( offline );
		textOf( offline, 0 ).insert( 9, ' two' );
		assert.throws(
			() => bridge.apply( Y.encodeStateAsUpdate( offline, vector ) ),
			/depends on updates/
		);
	} );

	it( 'refuses a new document with other content', () => {
		const server = createDoc( [ 'Hello' ] );
		const newDoc = rebuild( server );
		textOf( newDoc, 0 ).insert( 0, 'x' );
		assert.throws( () => new GenerationBridge( server, newDoc, 0, 0 ), BridgeError );
	} );

	it( 'keeps the content of both sides like Yjs, for random edits', () => {
		// Where two inserts at one place end up can differ from Yjs, so this
		// compares the characters of each block and the blocks, in any order.
		let seed = 1;
		const random = ( max: number ): number => {
			seed = ( seed * 1103515245 + 12345 ) % 2147483648;
			return seed % max;
		};
		const edit = ( doc: Y.Doc, label: string ): void => {
			const blocks = blocksOf( doc );
			const choice = random( 10 );
			if ( choice === 0 && blocks.length > 1 ) {
				blocks.delete( random( blocks.length ), 1 );
			} else if ( choice === 1 ) {
				blocks.insert( random( blocks.length + 1 ), [ block( label ) ] );
			} else if ( choice === 2 ) {
				blocks.get( random( blocks.length ) ).set( 'align', label );
			} else {
				const text = blocks.get( random( blocks.length ) ).get( 'content' ) as Y.Text;
				if ( choice < 6 && text.length > 0 ) {
					const index = random( text.length );
					text.delete( index, 1 + random( Math.min( 3, text.length - index ) ) );
				} else {
					text.insert( random( text.length + 1 ), label );
				}
			}
		};
		const summary = ( doc: Y.Doc ): string[] =>
			blocksOf( doc )
				.toArray()
				.map( value => ( value.get( 'content' ) as Y.Text ).toJSON().split( '' ).sort().join( '' ) )
				.sort();

		for ( let run = 0; run < 200; run++ ) {
			seed = run + 1;
			const server = createDoc( [ 'alpha', 'beta', 'gamma' ] );
			for ( let step = 0; step < 10; step++ ) {
				edit( server, 'a' );
			}
			const offline = copyOf( server );
			const plain = copyOf( server );
			const newDoc = rebuild( server );
			const bridge = new GenerationBridge( server, newDoc, 0, 0 );

			for ( let step = 0; step < 8; step++ ) {
				// The same edit, by index, on both documents of the server.
				const state = seed;
				edit( newDoc, 'n' );
				seed = state;
				edit( plain, 'n' );
			}
			for ( let step = 0; step < 8; step++ ) {
				edit( offline, 'o' );
			}
			bridge.apply( offlineUpdate( offline, bridge ) );
			Y.applyUpdate( plain, Y.encodeStateAsUpdate( offline ) );

			assert.deepStrictEqual( summary( newDoc ), summary( plain ), `run ${ run }` );
			bridge.destroy();
		}
	} );
} );
