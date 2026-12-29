# Custom post meta values not syncing

The most common issue we have seen is custom UI for editing post meta values that don't sync in the UI even though the underlying data is syncing. This is usually caused by one of two common patterns:

## Using uncontrolled inputs that don't respond to changes in the underlying data

It is important for your inputs to be "controlled" so they respond to changes in the underlying data state. See the ReactJS docs on [Controlled and uncontrolled components](https://react.dev/learn/sharing-state-between-components#controlled-and-uncontrolled-components) for more information.

If your input is uncontrolled then it is only responding to user input and not to input from other clients.

### Example: Uncontrolled vs. Controlled Input for WordPress Meta Field

Let's say you want to edit a custom meta field `"example_subtitle"` in your block.

#### 🚫 **Uncontrolled Input (Problematic)**

This input will **not update** if the meta value changes from another client—it's only controlled by user input on this component.

```js
import { useSelect, useDispatch } from '@wordpress/data';

export default function ExampleUncontrolledInput() {
	// This gets the current value from the store *once*.
	const metaValue = useSelect(
		select => select( 'core/editor' ).getEditedPostAttribute( 'meta' )?.example_subtitle,
		[]
	);
	const { editPost } = useDispatch( 'core/editor' );

	return (
		<input
			defaultValue={ metaValue || '' }
			// onChange handler updates post meta, but input itself will not update if meta changes elsewhere
			onChange={ event => {
				editPost( {
					meta: { example_subtitle: event.target.value },
				} );
			} }
		/>
	);
}
```

#### ✅ **Controlled Input (Recommended)**

This input always reflects the underlying meta value—changing live (and remaining in sync) when another client edits the value:

```js
import { useSelect, useDispatch } from '@wordpress/data';

export default function ExampleControlledInput() {
	const metaValue = useSelect(
		select => select( 'core/editor' ).getEditedPostAttribute( 'meta' )?.example_subtitle,
		[]
	);
	const { editPost } = useDispatch( 'core/editor' );

	return (
		<input
			value={ metaValue || '' }
			onChange={ event => {
				editPost( {
					meta: { example_subtitle: event.target.value },
				} );
			} }
		/>
	);
}
```

**Why this works:**
The input's value is always set from WordPress data. If another user or process updates the meta, the field updates in all open editors, ensuring consistent collaboration.

## Copying the value to local component state

It is also possible that you are already using a controlled input, but the underlying data is being copied into local component state which effectively "disconnects" the value from the data store.

#### 🚫 **Copying to `useState` (Anti-Pattern / Not Recommended)**

Copying post meta (or any shared attribute) into local React state using `useState` disconnects your component from the collaborative state. Updates from other clients (or the store itself) won't be received after the initial render, resulting in stale or conflicting data.

**Example (DON'T DO THIS):**

```js
import { useSelect, useDispatch } from '@wordpress/data';
import { useState } from 'react';

export default function ExampleUseStateInput() {
	const metaValue = useSelect(
		select => select( 'core/editor' ).getEditedPostAttribute( 'meta' )?.example_subtitle,
		[]
	);
	// 🚫 Copies value at mount; won't update if meta changes elsewhere!
	const [ value, setValue ] = useState( metaValue || '' );
	const { editPost } = useDispatch( 'core/editor' );

	return (
		<input
			value={ value }
			onChange={ event => {
				setValue( event.target.value );
				editPost( {
					meta: { example_subtitle: event.target.value },
				} );
			} }
		/>
	);
}
```

**What's wrong:**
This field's `value` is now local state. If another user edits the meta, `metaValue` will update in the store, but the input won't reflect that change because `useState` preserves its initial value across renders. This easily leads to data being overwritten or appearing out of sync.

#### ✅ **Correct: Always Source From Store**

Always use controlled inputs whose value is directly derived from WordPress data (the store). This keeps all open editors in sync.

**Correct Example:**

```js
import { useSelect, useDispatch } from '@wordpress/data';

export default function ExampleControlledInput() {
	const metaValue = useSelect(
		select => select( 'core/editor' ).getEditedPostAttribute( 'meta' )?.example_subtitle,
		[]
	);
	const { editPost } = useDispatch( 'core/editor' );

	return (
		<input
			value={ metaValue || '' }
			onChange={ event => {
				editPost( {
					meta: { example_subtitle: event.target.value },
				} );
			} }
		/>
	);
}
```

# Blocks that open a modal when added to the editor

We have seen custom blocks that open a modal for user input when the block is added to the editor. Since the post content syncs with all connected clients as soon as the block is added, that block loads and opens the modal for all users.

## Solution

If it's not possible to provide defaults and forgo the initial modal entirely, one option is for the block to show a placeholder UI that requires the user to click a button before showing the modal.

# Block attributes overwriting each other during concurrent edits

If your block stores structured data as an array attribute (e.g. a list of items, rows, or entries), concurrent edits to different elements in that array can overwrite each other. This is because the CRDT layer treats attributes as a single opaque value unless the attribute schema includes a `query` property.

## The problem

Consider a checklist block that stores items as an array of objects:

```json
{
	"attributes": {
		"items": {
			"type": "array",
			"default": [
				{ "text": "First item", "checked": false },
				{ "text": "Second item", "checked": false }
			]
		}
	}
}
```

At present, the entire `items` array is replaced atomically whenever any item changes. If User A checks item 1 while User B edits item 2's text, one user's change will overwrite the other's.

## The fix: add `query` to describe the array element structure

Adding a `query` property tells the CRDT layer to represent each array element as an individually-mergeable object. Concurrent edits to different items (or different properties of the same item) are then preserved without conflict.

```json
{
	"attributes": {
		"items": {
			"type": "array",
			"query": {
				"text": { "type": "string" },
				"checked": { "type": "boolean" }
			},
			"default": [
				{ "text": "First item", "checked": false },
				{ "text": "Second item", "checked": false }
			]
		}
	}
}
```

The `query` object describes the shape of each element in the array. Each key is a property name and its value is a type definition. This is the same `query` format used by core blocks like `core/table` for structured array data.

See the [checklist example](../examples/block-attributes-block/) for a working implementation.

# Storing derived values in synced attributes

If a value can be calculated from other state, such as block attributes or data in a store, do not save it in a synced attribute. Like [copying a value to local component state](#copying-the-value-to-local-component-state), this creates a second copy that can stop matching the original.

## The problem

Block attributes merge independently. Consider a block that stores `price`, `quantity`, and a `total` calculated from them:

```js
// 🚫 Stores a derived value in a synced attribute.
const onPriceChange = price => setAttributes( { price, total: price * quantity } );
const onQuantityChange = quantity => setAttributes( { quantity, total: price * quantity } );
```

Two users start with price `5`, quantity `2`, and total `10`:

1. Alice sets the price to `10`, and the total in that editor becomes `20`.
2. At roughly the same time, Bob sets the quantity to `3`, and the total in that editor becomes `15`.
3. The changes merge. Both peers now have price `10` and quantity `3`, but a total of either `20` or `15`. The correct total is `30`.

The event handlers run only for local edits, so neither peer recalculates after the merge. The total stays wrong until someone edits the price or quantity again.

## The fix: calculate the value where it is used

- **From the block's own attributes:** calculate it during render.

  ```js
  // ✅ Always matches the merged attributes.
  const total = attributes.price * attributes.quantity;
  ```

- **From other blocks, in the editor:** read their attributes with `useSelect` and calculate the value from them. [Block context](https://developer.wordpress.org/block-editor/reference-guides/block-api/block-context/) can also pass a parent block's attributes to its inner blocks.
- **On the front end:** use a dynamic block and calculate the value in `render.php`.

See the [recipe example](../examples/derived-blocks/) for a working implementation.

# Custom post meta values not present in the store

The post meta must be [registered](https://developer.wordpress.org/reference/functions/register_meta/) with the `show_in_rest` argument set to `true`. This makes the meta available in the REST API, which is used by the block editor.

```php
register_post_meta( 'post', 'example', [
	'show_in_rest' => true, // required for syncing
	'single' => true,
	'type' => 'string',
	'revisions_enabled' => true, // recommended to track via revision history.
] );
```
