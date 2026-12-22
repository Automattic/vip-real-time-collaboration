import { useBlockProps } from '@wordpress/block-editor';

export function Save( { attributes } ) {
	const { price, quantity } = attributes;
	return (
		<p { ...useBlockProps.save() }>
			{ quantity } &times; { price }
		</p>
	);
}
