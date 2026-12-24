/**
 * External dependencies
 */
import { RichText, useBlockProps } from '@wordpress/block-editor';

export function Save( { attributes } ) {
	return (
		<li { ...useBlockProps.save() }>
			<RichText.Content
				tagName="p"
				className="recipe-step__instruction"
				value={ attributes.instruction }
			/>
		</li>
	);
}
