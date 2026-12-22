/**
 * External dependencies
 */
import { useBlockProps } from '@wordpress/block-editor';
import { __ } from '@wordpress/i18n';

/**
 * Order Total is a passive sink for the derived value.
 *
 * It deliberately does NOT:
 *   - watch the Product Price block,
 *   - run a useEffect that re-derives `total`,
 *   - write back to Product Price.
 *
 * Keeping the dependency strictly one-way (Product Price -> Order Total) is
 * what prevents a true cycle: there is no path here that could re-broadcast in
 * response to receiving a synced change.
 */
export function Edit( { attributes } ) {
	return (
		<div { ...useBlockProps() }>
			{ __( 'Order total:', 'example-derived-blocks' ) }{ ' ' }
			<strong>{ attributes.total ?? 0 }</strong>
		</div>
	);
}
