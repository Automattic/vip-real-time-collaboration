/**
 * External dependencies
 */
import { InnerBlocks } from '@wordpress/block-editor';

/**
 * Only the steps are saved. The total is calculated in render.php.
 */
export function Save() {
	return <InnerBlocks.Content />;
}
