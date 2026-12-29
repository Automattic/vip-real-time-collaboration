/**
 * External dependencies
 */
import { RichText, useBlockProps } from '@wordpress/block-editor';
import { TextControl } from '@wordpress/components';
import { __ } from '@wordpress/i18n';

/**
 * A step only updates its own attributes. It does not need to know that the
 * parent Recipe block uses `minutes` to calculate a total.
 */
export function Edit( { attributes, setAttributes } ) {
	const { instruction, minutes } = attributes;

	return (
		<li { ...useBlockProps() }>
			<RichText
				tagName="p"
				value={ instruction }
				onChange={ value => setAttributes( { instruction: value } ) }
				placeholder={ __( 'Describe this step', 'example-derived-blocks' ) }
			/>
			<TextControl
				__next40pxDefaultSize
				__nextHasNoMarginBottom
				type="number"
				min={ 0 }
				label={ __( 'Minutes', 'example-derived-blocks' ) }
				value={ minutes }
				onChange={ value =>
					setAttributes( {
						minutes: Math.max( 0, parseInt( value, 10 ) || 0 ),
					} )
				}
			/>
		</li>
	);
}
