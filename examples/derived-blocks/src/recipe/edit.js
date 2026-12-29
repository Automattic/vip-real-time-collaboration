/**
 * External dependencies
 */
import {
	store as blockEditorStore,
	useBlockProps,
	useInnerBlocksProps,
} from '@wordpress/block-editor';
import { useSelect } from '@wordpress/data';
import { __, _n, sprintf } from '@wordpress/i18n';

const ALLOWED_BLOCKS = [ 'example/recipe-step' ];
const TEMPLATE = [ [ 'example/recipe-step' ], [ 'example/recipe-step' ] ];

/**
 * The total prep time is derived from the inner Recipe Step blocks, so it is
 * calculated here and never stored in an attribute. Each step's `minutes`
 * attribute syncs between peers, and every peer calculates the total from the
 * merged values.
 */
export function Edit( { clientId } ) {
	const totalMinutes = useSelect(
		select =>
			select( blockEditorStore )
				.getBlocks( clientId )
				.reduce( ( total, step ) => total + step.attributes.minutes, 0 ),
		[ clientId ]
	);

	const innerBlocksProps = useInnerBlocksProps(
		{},
		{ allowedBlocks: ALLOWED_BLOCKS, template: TEMPLATE }
	);

	return (
		<div { ...useBlockProps() }>
			<p>
				{ __( 'Total prep time:', 'example-derived-blocks' ) }{ ' ' }
				<strong>
					{ sprintf(
						/* translators: %d: number of minutes. */
						_n( '%d minute', '%d minutes', totalMinutes, 'example-derived-blocks' ),
						totalMinutes
					) }
				</strong>
			</p>
			<ol { ...innerBlocksProps } />
		</div>
	);
}
