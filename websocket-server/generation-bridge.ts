/**
 * Carries edits made on a document's previous generation into its current
 * generation, after a rotation.
 *
 * A rotation replaces a room's document with a rebuilt one that has the same
 * content and new item IDs. Some clients cannot take part in time: a client
 * that was offline, or one whose edits reached the server after the server
 * moved to the new document (for example an undo pressed while the
 * replacement was on its way). Their edits refer to items of the old
 * document, so Yjs cannot apply them to the new one.
 *
 * The bridge keeps a copy of the old document and, for each item that was
 * visible at the rotation, the item that holds the same content in the new
 * document. A client's update is applied to the old copy, and each change it
 * made there is made again on the new document:
 *
 * - An insert goes to the same parent, right after the content that is left
 *   of it in the old document. Inserts into a block that someone deleted on
 *   the new document are deleted, as Yjs does with concurrent edits.
 * - A delete removes the same content from the new document, if it is still
 *   there.
 * - A map value is set on the same map. A deleted map value is deleted only
 *   if nobody set a newer one on the new document.
 *
 * Both sides of a concurrent edit are kept, as with Yjs, but where two inserts
 * at the same place end up relative to each other can differ from Yjs.
 *
 * The bridge supports the types and content that Gutenberg stores: maps,
 * arrays and texts, without text formatting. An update with anything else
 * fails with `BridgeError` before it changes the new document. A failure
 * while the bridge changes the new document undoes what it changed.
 */

import * as Y from 'yjs';

export class BridgeError extends Error {
	public constructor( message: string ) {
		super( message );
		this.name = 'BridgeError';
	}
}

/** Origin of the bridge's transactions on the new document. */
export const BRIDGE_ORIGIN = 'vip-rtc-generation-bridge';

/** A range of old item IDs, and where the same content starts in the new document. */
interface Segment {
	clock: number;
	len: number;
	targetClient: number;
	targetClock: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Yjs types differ in their event type.
type Type = Y.AbstractType< any >;

function isCountableLive( item: Y.Item ): boolean {
	return ! item.deleted && item.countable;
}

function contentKey( item: Y.Item, offset: number, len: number ): string {
	const content = item.content;
	if ( content instanceof Y.ContentString ) {
		return content.str.slice( offset, offset + len );
	}
	if ( content instanceof Y.ContentAny ) {
		return JSON.stringify( content.arr.slice( offset, offset + len ) );
	}
	return content.constructor.name;
}

function isSupportedType( type: unknown ): type is Y.Map< unknown > | Y.Array< unknown > | Y.Text {
	return type instanceof Y.Map || type instanceof Y.Array || type instanceof Y.Text;
}

function createEmptyLike( type: Type ): Type {
	if ( type instanceof Y.Map ) {
		return new Y.Map();
	}
	if ( type instanceof Y.Array ) {
		return new Y.Array();
	}
	if ( type instanceof Y.Text ) {
		return new Y.Text();
	}
	throw new BridgeError( 'Unsupported type' );
}

/**
 * Limits for one update, so that one client cannot stall the room's worker.
 * Finding the index of an item walks its parent's items, and Yjs walks them
 * again for each insert or delete by index, so an update with many changes
 * in a long list costs the square of its size. Offline typing makes a few
 * changes per paragraph. Past either limit the update fails, and the client
 * keeps its edits by reloading.
 */
export const MAX_BRIDGE_STEPS = 2_000_000;
export const MAX_BRIDGE_CHANGES = 5_000;

export class GenerationBridge {
	/** The generation of the old document. */
	public readonly generation: number;
	/** The generation ID of the old document. */
	public readonly generationId: number;
	/** A copy of the old document, kept up to date with the bridged edits. */
	public readonly oldDoc: Y.Doc;
	private readonly newDoc: Y.Doc;
	private readonly segments = new Map< number, Segment[] >();
	/** Items visited by the current update. See `MAX_BRIDGE_STEPS`. */
	private steps = 0;
	/** Inserts and deletes made by the current update. See `MAX_BRIDGE_CHANGES`. */
	private changes = 0;

	/**
	 * @param source     The old document, at the rotation.
	 * @param newDoc     The new document, right after it was filled with the rebuilt update.
	 * @param generation   The generation of the old document.
	 * @param generationId The generation ID of the old document.
	 */
	public constructor( source: Y.Doc, newDoc: Y.Doc, generation: number, generationId: number ) {
		this.generation = generation;
		this.generationId = generationId;
		this.newDoc = newDoc;
		// Without garbage collection, deleted content keeps its place, so later
		// inserts next to it land where they belong.
		this.oldDoc = new Y.Doc( { gc: false } );
		Y.applyUpdateV2( this.oldDoc, Y.encodeStateAsUpdateV2( source ) );

		try {
			this.oldDoc.share.forEach( ( oldRoot, name ) => {
				if ( oldRoot._start !== null ) {
					throw new BridgeError( 'Unsupported root type' );
				}
				this.pairEntries( oldRoot, newDoc.share.get( name ) );
			} );
		} catch ( error ) {
			this.oldDoc.destroy();
			throw error;
		}
		this.segments.forEach( list => list.sort( ( a, b ) => a.clock - b.clock ) );
	}

	/** The state vector of the old document, for the sync step 1 sent to a client of the old generation. */
	public stateVector(): Uint8Array {
		return Y.encodeStateVector( this.oldDoc );
	}

	public destroy(): void {
		this.oldDoc.destroy();
	}

	/**
	 * Apply a client's update (Yjs V1, as in y-websocket sync messages) to the
	 * old document, and make its changes on the new document.
	 *
	 * @throws {BridgeError} When the update has content the bridge cannot move,
	 *                       or misses updates it depends on.
	 */
	public apply( update: Uint8Array ): void {
		this.steps = 0;
		this.changes = 0;
		const result: { failure: Error | null } = { failure: null };
		const onAfterTransaction = ( transaction: Y.Transaction ): void => {
			if ( result.failure === null ) {
				try {
					this.translate( transaction );
				} catch ( error ) {
					result.failure = error instanceof Error ? error : new BridgeError( String( error ) );
				}
			}
		};
		// Translate before Yjs merges and collects the new items at the end of
		// the transaction.
		this.oldDoc.on( 'afterTransaction', onAfterTransaction );
		try {
			Y.applyUpdate( this.oldDoc, update );
		} finally {
			this.oldDoc.off( 'afterTransaction', onAfterTransaction );
		}
		if ( result.failure !== null ) {
			throw result.failure;
		}
		if ( this.oldDoc.store.pendingStructs !== null || this.oldDoc.store.pendingDs !== null ) {
			throw new BridgeError( 'The update depends on updates the server does not have' );
		}
	}

	private countChange(): void {
		this.changes += 1;
		if ( this.changes > MAX_BRIDGE_CHANGES ) {
			throw new BridgeError( 'The update is too large to carry over' );
		}
	}

	/** The index of the first character of `item` among the visible content of its parent. */
	private indexOf( parent: Type, item: Y.Item ): number {
		let index = 0;
		for ( let n = parent._start; n !== null && n !== item; n = n.right ) {
			this.steps += 1;
			if ( this.steps > MAX_BRIDGE_STEPS ) {
				throw new BridgeError( 'The update is too large to carry over' );
			}
			if ( isCountableLive( n ) ) {
				index += n.length;
			}
		}
		return index;
	}

	// Pairing at construction.

	private pairEntries( oldType: Type, newType: Type | undefined ): void {
		oldType._map.forEach( ( item, key ) => {
			if ( item.deleted ) {
				return;
			}
			const target = newType?._map.get( key );
			if ( ! target || target.deleted || target.length !== item.length ) {
				throw new BridgeError( 'The new document has other content' );
			}
			this.pair( item, 0, target, 0, item.length );
		} );
	}

	private pairSequence( oldType: Type, newType: Type ): void {
		let target = newType._start;
		let targetOffset = 0;
		const skipHidden = (): void => {
			while ( target !== null && ! isCountableLive( target ) ) {
				target = target.right;
				targetOffset = 0;
			}
		};
		for ( let item = oldType._start; item !== null; item = item.right ) {
			if ( ! isCountableLive( item ) ) {
				continue;
			}
			let offset = 0;
			while ( offset < item.length ) {
				skipHidden();
				if ( target === null ) {
					throw new BridgeError( 'The new document has other content' );
				}
				const len = Math.min( item.length - offset, target.length - targetOffset );
				this.pair( item, offset, target, targetOffset, len );
				offset += len;
				targetOffset += len;
				if ( targetOffset === target.length ) {
					target = target.right;
					targetOffset = 0;
				}
			}
		}
		skipHidden();
		if ( target !== null ) {
			throw new BridgeError( 'The new document has other content' );
		}
	}

	private pair(
		item: Y.Item,
		offset: number,
		target: Y.Item,
		targetOffset: number,
		len: number
	): void {
		// Map values can differ: the rotation sets a new generation.
		if (
			item.content.constructor !== target.content.constructor ||
			( item.parentSub === null &&
				contentKey( item, offset, len ) !== contentKey( target, targetOffset, len ) )
		) {
			throw new BridgeError( 'The new document has other content' );
		}
		this.addSegment(
			item.id.client,
			item.id.clock + offset,
			len,
			target.id.client,
			target.id.clock + targetOffset
		);
		if ( item.content instanceof Y.ContentType ) {
			const oldType = item.content.type;
			const newType = ( target.content as Y.ContentType ).type;
			if ( oldType.constructor !== newType.constructor ) {
				throw new BridgeError( 'The new document has other content' );
			}
			this.pairEntries( oldType, newType );
			this.pairSequence( oldType, newType );
		}
	}

	// The map from old IDs to new IDs.

	private addSegment(
		client: number,
		clock: number,
		len: number,
		targetClient: number,
		targetClock: number
	): void {
		let list = this.segments.get( client );
		if ( ! list ) {
			list = [];
			this.segments.set( client, list );
		}
		const segment = { clock, len, targetClient, targetClock };
		// Pairing appends and sorts once. Later additions keep the order.
		const index = this.findSegment( list, clock ) + 1;
		list.splice( index, 0, segment );
	}

	/** The index of the last segment that starts at or before `clock`, or -1. */
	private findSegment( list: Segment[], clock: number ): number {
		let low = 0;
		let high = list.length - 1;
		let found = -1;
		while ( low <= high ) {
			const middle = Math.floor( ( low + high ) / 2 );
			if ( ( list[ middle ]?.clock ?? Infinity ) <= clock ) {
				found = middle;
				low = middle + 1;
			} else {
				high = middle - 1;
			}
		}
		return found;
	}

	/** The new ID that holds the content of an old ID, if the content was visible at the rotation or was moved since. */
	private lookup( client: number, clock: number ): Y.ID | null {
		const list = this.segments.get( client );
		if ( ! list ) {
			return null;
		}
		const segment = list[ this.findSegment( list, clock ) ];
		if ( ! segment || clock >= segment.clock + segment.len ) {
			return null;
		}
		return Y.createID( segment.targetClient, segment.targetClock + clock - segment.clock );
	}

	/** Each new ID range that holds part of an old ID range. */
	private lookupRange( client: number, clock: number, len: number ): Array< [ Y.ID, number ] > {
		const ranges: Array< [ Y.ID, number ] > = [];
		const list = this.segments.get( client ) ?? [];
		const end = clock + len;
		for ( let index = Math.max( 0, this.findSegment( list, clock ) ); ; index++ ) {
			const segment = list[ index ];
			if ( ! segment || segment.clock >= end ) {
				break;
			}
			const start = Math.max( clock, segment.clock );
			const stop = Math.min( end, segment.clock + segment.len );
			if ( start < stop ) {
				ranges.push( [
					Y.createID( segment.targetClient, segment.targetClock + start - segment.clock ),
					stop - start,
				] );
			}
		}
		return ranges;
	}

	/** The item of the new document that holds an ID, or null after garbage collection, when its parent was deleted. */
	private newItem( id: Y.ID ): Y.Item | null {
		const struct = Y.getItem( this.newDoc.store, id );
		return struct instanceof Y.Item ? struct : null;
	}

	// Translation of one transaction on the old document.

	private translate( transaction: Y.Transaction ): void {
		const inserted = new Set< Y.Item >();
		transaction.afterState.forEach( ( after, client ) => {
			const before = transaction.beforeState.get( client ) ?? 0;
			const structs = this.oldDoc.store.clients.get( client );
			if ( after <= before || ! structs ) {
				return;
			}
			for ( const struct of structs.slice( Y.findIndexSS( structs, before ) ) ) {
				if ( struct.id.clock >= after ) {
					break;
				}
				if ( struct.id.clock >= before && struct instanceof Y.Item && ! struct.deleted ) {
					inserted.add( struct );
				}
			}
		} );

		// The new items whose parent existed before. Items inside a new type
		// move with it.
		const roots: Y.Item[] = [];
		inserted.forEach( item => {
			const parentItem = ( item.parent as Type )._item;
			if ( parentItem === null || ! inserted.has( parentItem ) ) {
				this.check( item );
				roots.push( item );
			}
		} );

		const deleted: Y.Item[] = [];
		Y.iterateDeletedStructs( transaction, transaction.deleteSet, struct => {
			if ( struct instanceof Y.Item ) {
				deleted.push( struct );
			}
		} );

		if ( roots.length === 0 && deleted.length === 0 ) {
			return;
		}
		// The parent of each new item must be known before anything changes.
		const targets = new Map< Type, Type | null >();
		for ( const item of roots ) {
			const parent = item.parent as Type;
			if ( ! targets.has( parent ) ) {
				targets.set( parent, this.target( parent ) );
			}
		}

		// Undoes a translation that fails halfway, so that no part of an edit
		// stays on the new document.
		const undo = new Y.UndoManager( Array.from( this.newDoc.share.values() ), {
			trackedOrigins: new Set( [ BRIDGE_ORIGIN ] ),
			captureTimeout: 0,
		} );
		try {
			this.newDoc.transact( () => this.change( roots, deleted, targets ), BRIDGE_ORIGIN );
		} catch ( error ) {
			undo.undo();
			throw error;
		} finally {
			undo.destroy();
		}
	}

	/** Make the changes of one transaction on the new document. */
	private change( roots: Y.Item[], deleted: Y.Item[], targets: Map< Type, Type | null > ): void {
		const sequences = new Map< Type, Set< Y.Item > >();
		for ( const item of roots ) {
			const parent = item.parent as Type;
			const target = targets.get( parent ) as Type | null;
			if ( target === null ) {
				// Someone deleted the parent on the new document. Yjs also
				// drops edits inside a deleted type.
				continue;
			}
			if ( item.parentSub !== null ) {
				this.copy( item, target, item.parentSub );
			} else {
				let items = sequences.get( parent );
				if ( ! items ) {
					items = new Set();
					sequences.set( parent, items );
				}
				items.add( item );
			}
		}
		// Left to right, so that each insert finds the one before it.
		sequences.forEach( ( items, parent ) => {
			const target = targets.get( parent ) as Type;
			for ( let item = parent._start; item !== null; item = item.right ) {
				if ( items.has( item ) ) {
					this.copy( item, target, this.indexAfterLeft( item, target ) );
				}
			}
		} );
		for ( const item of deleted ) {
			for ( const [ id, len ] of this.lookupRange( item.id.client, item.id.clock, item.length ) ) {
				this.deleteRange( id, len );
			}
		}
	}

	/** Throw unless the bridge can copy an item and its content. */
	private check( item: Y.Item ): void {
		const content = item.content;
		const parent = item.parent as Type;
		if ( ! isSupportedType( parent ) && parent._item !== null ) {
			throw new BridgeError( 'Unsupported parent type' );
		}
		if ( parent._item === null && item.parentSub === null ) {
			throw new BridgeError( 'Unsupported root type' );
		}
		if ( content instanceof Y.ContentType ) {
			if (
				! isSupportedType( content.type ) ||
				( parent instanceof Y.Text && item.parentSub === null )
			) {
				throw new BridgeError( 'Unsupported type' );
			}
			content.type._map.forEach( child => ! child.deleted && this.check( child ) );
			for ( let child = content.type._start; child !== null; child = child.right ) {
				if ( ! child.deleted ) {
					this.check( child );
				}
			}
			return;
		}
		const textContent = content instanceof Y.ContentString || content instanceof Y.ContentEmbed;
		const valueContent = content instanceof Y.ContentAny || content instanceof Y.ContentBinary;
		if ( parent instanceof Y.Text && item.parentSub === null ? ! textContent : ! valueContent ) {
			// Formatting, sub documents and JSON content.
			throw new BridgeError( 'Unsupported content' );
		}
	}

	/**
	 * The type on the new document that matches a type on the old one, or null
	 * when someone deleted it on the new document.
	 */
	private target( parent: Type ): Type | null {
		if ( parent._item === null ) {
			return this.newDoc.getMap( Y.findRootTypeKey( parent ) );
		}
		const id = this.lookup( parent._item.id.client, parent._item.id.clock );
		if ( id === null ) {
			// A parent deleted before the rotation has no new items: they are
			// deleted too, and not in `inserted`.
			throw new BridgeError( 'Unknown parent' );
		}
		const item = this.newItem( id );
		if ( item === null || item.deleted ) {
			return null;
		}
		if ( ! ( item.content instanceof Y.ContentType ) ) {
			throw new BridgeError( 'The new document has other content' );
		}
		return item.content.type;
	}

	/** Where to insert an item on the new document: after the content that is left of it on the old one. */
	private indexAfterLeft( item: Y.Item, target: Type ): number {
		for ( let left = item.left; left !== null; left = left.left ) {
			if ( ! left.countable ) {
				continue;
			}
			const id = this.lookup( left.id.client, left.id.clock + left.length - 1 );
			if ( id === null ) {
				continue;
			}
			const anchor = this.newItem( id );
			if ( anchor === null || anchor.parent !== target ) {
				throw new BridgeError( 'The new document has other content' );
			}
			return (
				this.indexOf( target, anchor ) +
				( isCountableLive( anchor ) ? id.clock - anchor.id.clock + 1 : 0 )
			);
		}
		return 0;
	}

	/** Copy an item to the new document, and remember where it went. */
	private copy( item: Y.Item, target: Type, place: number | string ): void {
		this.countChange();
		const client = this.newDoc.clientID;
		const before = Y.getState( this.newDoc.store, client );
		const content = item.content;
		// A string or embed for a text, otherwise the values of the item.
		const values =
			content instanceof Y.ContentType ? [ createEmptyLike( content.type ) ] : content.getContent();

		if ( typeof place === 'string' ) {
			( target as unknown as Y.Map< unknown > ).set( place, values[ values.length - 1 ] );
		} else if ( target instanceof Y.Text ) {
			if ( content instanceof Y.ContentString ) {
				target.insert( place, content.str );
			} else {
				target.insertEmbed( place, ( content as Y.ContentEmbed ).embed as object );
			}
		} else {
			( target as unknown as Y.Array< unknown > ).insert( place, values );
		}

		if ( Y.getState( this.newDoc.store, client ) - before !== item.length ) {
			throw new BridgeError( 'Unexpected change on the new document' );
		}
		this.addSegment( item.id.client, item.id.clock, item.length, client, before );

		if ( content instanceof Y.ContentType ) {
			const created = (
				( this.newItem( Y.createID( client, before ) ) as Y.Item ).content as Y.ContentType
			 ).type;
			this.fill( content.type, created );
		}
	}

	/** Copy the visible content of a new type. */
	private fill( source: Type, target: Type ): void {
		source._map.forEach( ( item, key ) => {
			if ( ! item.deleted ) {
				this.copy( item, target, key );
			}
		} );
		let index = 0;
		for ( let item = source._start; item !== null; item = item.right ) {
			if ( isCountableLive( item ) ) {
				this.copy( item, target, index );
				index += item.length;
			}
		}
	}

	/** Delete the content of a new ID range, where it is still visible. */
	private deleteRange( id: Y.ID, len: number ): void {
		let clock = id.clock;
		const end = id.clock + len;
		while ( clock < end ) {
			const struct = Y.getItem( this.newDoc.store, Y.createID( id.client, clock ) );
			const offset = clock - struct.id.clock;
			const count = Math.min( end - clock, struct.length - offset );
			// A collected struct is deleted already.
			const item = struct instanceof Y.Item ? struct : null;
			if ( item !== null && ! item.deleted ) {
				this.countChange();
				const parent = item.parent as Type;
				if ( item.parentSub !== null ) {
					if ( parent._map.get( item.parentSub ) === item ) {
						( parent as unknown as Y.Map< unknown > ).delete( item.parentSub );
					}
				} else if ( parent instanceof Y.Text || parent instanceof Y.Array ) {
					parent.delete( this.indexOf( parent, item ) + offset, count );
				} else {
					throw new BridgeError( 'Unsupported parent type' );
				}
			}
			clock += count;
		}
	}
}
