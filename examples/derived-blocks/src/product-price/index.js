/**
 * External dependencies
 */
import { registerBlockType } from '@wordpress/blocks';

/**
 * Internal dependencies
 */
import metadata from './block.json';
import { Edit } from './edit';
import './editor.css';
import { Save } from './save';

// Register the block.
registerBlockType( metadata.name, {
	edit: Edit,
	save: Save,
} );
