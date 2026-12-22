/**
 * External dependencies
 */
import { useBlockProps, store as blockEditorStore } from '@wordpress/block-editor';
import { TextControl } from '@wordpress/components';
import { useDispatch, useRegistry } from '@wordpress/data';
import { __ } from '@wordpress/i18n';

/**
 * Internal dependencies
 */
import { deriveTotal } from '../shared/derive';

/**
 * The block we derive into. In a multi-instance document you'd link a specific
 * target (e.g. a shared `groupId` attribute, or storing the target clientId on
 * this block) instead of "first block of that type" — see the README.
 */
const TARGET_BLOCK = 'example/order-total';

export function Edit( { attributes, setAttributes } ) {
	const { price, quantity } = attributes;
	const registry = useRegistry();
	const { updateBlockAttributes } = useDispatch( blockEditorStore );

	/**
	 * Derive and write the Order Total.
	 *
	 * This is an *imperative* path: it only runs on the client whose user
	 * actually edited this block. Remote peers receive both this block's edit
	 * AND the derived Order Total as already-applied store updates, so they
	 * never re-run this — there's no second derivation to echo back. That is
	 * the "only the originator derives" rule, encoded structurally (a block can
	 * not read whether an attribute change came from a local edit or a remote
	 * sync, so we never put derivation in a reactive effect/subscription).
	 *
	 * @param {number} nextPrice    The price to derive from.
	 * @param {number} nextQuantity The quantity to derive from.
	 */
	function pushDerived( nextPrice, nextQuantity ) {
		const total = deriveTotal( nextPrice, nextQuantity );

		// Read FRESH state inside the handler to avoid stale closures.
		const sel = registry.select( blockEditorStore );
		const [ targetId ] = sel.getBlocksByName( TARGET_BLOCK );
		if ( ! targetId ) {
			return; // No Order Total block in the document — nothing to do.
		}

		// Idempotency guard: bail if the target already holds the derived value.
		// Guarantees convergence and prevents a redundant broadcast.
		if ( sel.getBlockAttributes( targetId )?.total === total ) {
			return;
		}

		updateBlockAttributes( targetId, { total } );
	}

	/**
	 * Atomicity: both edits run inside one `registry.batch`, so the block
	 * editor's single store subscriber flushes ONCE — one `editEntityRecord`,
	 * one CRDT transaction. The price edit and the derived total sync as a unit
	 * and undo as a single step; peers never observe a standalone "total
	 * changed" event to react to.
	 *
	 * @param {Object} patch Partial attributes for this block.
	 */
	function onChange( patch ) {
		registry.batch( () => {
			setAttributes( patch );
			pushDerived(
				patch.price ?? price,
				patch.quantity ?? quantity
			);
		} );
	}

	return (
		<div { ...useBlockProps() }>
			<TextControl
				__next40pxDefaultSize
				__nextHasNoMarginBottom
				type="number"
				label={ __( 'Price', 'example-derived-blocks' ) }
				value={ price }
				onChange={ ( value ) =>
					onChange( { price: Number( value ) } )
				}
			/>
			<TextControl
				__next40pxDefaultSize
				__nextHasNoMarginBottom
				type="number"
				label={ __( 'Quantity', 'example-derived-blocks' ) }
				value={ quantity }
				onChange={ ( value ) =>
					onChange( { quantity: Number( value ) } )
				}
			/>
		</div>
	);
}
