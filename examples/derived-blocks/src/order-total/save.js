import { useBlockProps } from '@wordpress/block-editor';

export function Save( { attributes } ) {
	return (
		<p { ...useBlockProps.save() }>
			Order total: { attributes.total ?? 0 }
		</p>
	);
}
