# Derived blocks: updating one block from another

This code example shows how editing one block can update a value in another block without causing an update loop between peers during collaborative editing.

## Product Price and Order Total

This example registers two blocks. "Product Price" holds a price and a quantity. "Order Total" shows the total derived from them. Add one of each to a post, then edit the price or quantity.

The example updates the first Order Total block it finds. To support several pairs in one post, link them explicitly, for example with a shared ID attribute on both blocks.

## Syncing

A synced change from a peer reaches the editor as an ordinary attribute update. A block cannot tell whether an attribute changed because of a local edit or a remote one, so deriving a value in a `useEffect` hook would run on every peer:

```js
// Avoid: this runs on every peer, for local and remote changes.
useEffect( () => {
	updateBlockAttributes( orderTotalId, { total: price * quantity } );
}, [ price, quantity ] );
```

This example avoids that in four ways:

- **Only the person editing derives the value.** The calculation runs in the `onChange` handler, not in an effect.
- **Both changes are made together.** `registry.batch()` groups the edit and the derived total.
- **Repeating the calculation is harmless.** It depends only on price and quantity, and nothing is written if the total is already correct.
- **Updates flow one way.** Order Total only displays its value. It never writes back to Product Price.
