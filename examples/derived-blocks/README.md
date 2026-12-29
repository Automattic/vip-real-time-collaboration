# Derived values: calculate, don't store

This code example shows how one block can display a value derived from other blocks during collaborative editing, without storing that value in a synced attribute.

## Recipe and Recipe Step

This example registers two blocks. "Recipe" contains "Recipe Step" inner blocks, each with an instruction and a number of minutes. Recipe shows the total prep time, which is the sum of the minutes in its steps.

## Syncing

Each step's `minutes` attribute syncs automatically. The total is not an attribute, so it never syncs. It is calculated wherever it is shown:

- **In the editor**, Recipe reads its steps with `useSelect` and adds up their minutes during render. When any step changes, locally or from a peer, the total is recalculated.
- **On the front end**, Recipe is a dynamic block. `render.php` adds up the minutes from the saved steps.

## Why not store the total?

Attributes merge independently, so a stored total can end up not matching the values it came from. Suppose a recipe has two 5-minute steps and stored a `totalMinutes` attribute of `10`:

1. Alice changes the first step to `10` minutes, and the total in that editor becomes `15`.
2. At roughly the same time, Bob changes the second step to `20` minutes, and the total in that editor becomes `25`.
3. The changes merge. Both peers now have steps of `10` and `20` minutes, but a total of either `15` or `25`. The correct total is `30`.

Calculating the total in an event handler does not prevent this, because the handler runs only for a local edit and neither peer recalculates after the merge. Updating the attribute in a `useEffect` hook is not a good fix either: it runs on every peer, so each one writes to the shared document in response to the others' changes.

See [Storing derived values in synced attributes](../../docs/COMMON_ISSUES.md#storing-derived-values-in-synced-attributes) for general guidance.
