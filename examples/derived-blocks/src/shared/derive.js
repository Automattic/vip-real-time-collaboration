/**
 * Pure, deterministic, idempotent derivation of the order total.
 *
 * Keeping this a pure function is what guarantees convergence in real-time
 * collaboration: re-applying it on any peer yields the same result, so the
 * idempotency guard in the editor can short-circuit and nothing is re-broadcast.
 * No timestamps, counters, or randomness — those would make it non-convergent
 * and could sustain a peer-to-peer update loop.
 *
 * @param {number} price    The unit price.
 * @param {number} quantity The quantity.
 * @return {number} The derived total.
 */
export const deriveTotal = ( price, quantity ) =>
	Number( price || 0 ) * Number( quantity || 0 );
