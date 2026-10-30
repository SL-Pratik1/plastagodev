/**
 * A job's booked m², as the driver reads it.
 *
 * ⚠️ The run sheet sends 0 for a job that carries no area — a fixed-price order
 * (Wisdom's) names a price and no square metres — and "0 m²" reads as "nothing
 * to collect" to someone standing at the truck. The wire keeps sending a number
 * so the Flutter driver app's contract is untouched; only the words change.
 */
export function formatBookedArea(squareMetres: number): string {
  return squareMetres > 0 ? `${squareMetres.toLocaleString('en-AU')} m²` : 'm² not given';
}

/**
 * The bags on a bagged job, the same way: once the driver has counted them,
 * that count (0 included — it was counted); before that, the booked number,
 * where 0 means nobody gave one. "0 bags" on a bagged job read as an error.
 */
export function formatBags(collected: number | null, booked: number): string {
  const count = collected ?? (booked > 0 ? booked : null);
  if (count === null) return 'bags not given';
  return `${String(count)} bag${count === 1 ? '' : 's'}`;
}
