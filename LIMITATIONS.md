# Handoff: doc rotation with undo history (paused)

I'm pausing the doc rotation experiment and handing off where it stands, in case anyone picks it up. The goal was to shrink oversized Yjs docs while people keep editing, with no reload, and keep each person's last 50 undo steps across the switch.

## Where the code is

- Plugin: https://github.com/Automattic/vip-real-time-collaboration/tree/experiment/add-doc-rotation-with-history (code at da7bb65)
- Gutenberg: https://github.com/WordPress/gutenberg/tree/experiment/add-doc-rotation-with-history (head cc3e76ed0d7)

Both sides are needed. The server rotates the doc and runs the handshake, and Gutenberg moves each tab onto the new doc and carries its undo stacks over. There are no PRs. I stopped before opening them.

## What works

- Typing through a rotation, with several users, loses no keystrokes. The five-user test passed every run (3 of 3 on the final code).
- Undo and redo work after a rotation, tested in real Helium and Safari before the final memory fix.
- A tab that was offline or backgrounded during a rotation comes back within 5 minutes with its offline edits and its undo history.
- Memory stays flat across repeated rotations, with 0.4 to 0.8 MB of growth between rotations 2 and 4.
- Tabs pause briefly during a switch, usually under 400 ms and up to 1.3 s in real browsers. Past 0.5 s, a "Syncing your changes…" snackbar shows.

## Why I paused

- **Undo after a switch can delete other people's text.** The rebuilt doc stores each text as one item, and undoing a restored copy can delete to the end of that item. It happened in about 5% of long-undo fuzz runs, and it's the main blocker.
- **Edit order can change.** An edit carried across the switch, or restored by undo after one, can land next to its neighbours in a different order ("HelloAB" becomes "HelloBA"). Everyone converges on the same doc, but I count that as data loss. A stricter fuzz test hit it in 8 of 598 seeds.
- **The trigger measures encoded size, not struct count or heap.** Two docs of the same size can use very different amounts of memory, so rotation can miss the docs that actually hurt us.
- **It's complex.** There's a multi-step handshake, a server-side bridge and shadow doc for tabs that come back, and coordinated changes in both repos.

## Other limitations

- One tab on a Gutenberg without the new hooks stops rotation for that post until it leaves. A tab like that coming back after a rotation gets Gutenberg's generic "refresh" dialog and keeps its content. A friendlier "new version available" prompt, like Linear's, isn't built.
- A tab coming back after the 5-minute grace period gets a reload prompt if it has unsaved edits (it keeps its content). Without unsaved edits, it gets the new doc and keeps its undo history only if others changed text and not blocks.
- If an offline edit is too big for the bridge to carry in full (more than 5,000 changes, too much work, or missing dependencies), that tab gets the reload prompt. If the bridge was partway through, it stops for that generation, and later returning tabs are handled as if the grace period had ended.
- During the grace window, the server holds the old doc (0.2 to 27 MB in tests) plus a shadow copy (up to about 5 MB).
- Edits inside a block someone else deleted are dropped. Moving a block above a paragraph with an offline edit loses that edit. Both happen without rotation too.

## If you pick it up, I'd start with

1. The undo bug that deletes other people's text. Nothing else matters until that's fixed. The options I found: split items at undo-step edges when moving history, keep author boundaries when rebuilding the doc, or patch Yjs.
2. Triggering rotation on struct count instead of encoded size, so it catches the docs that are heavy in memory and not just big on disk.
3. Making edit order after a switch match plain Yjs exactly, so nothing shifts around.
