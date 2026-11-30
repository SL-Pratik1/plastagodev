import { formatWeight } from '@/lib/format';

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
 * What a stop is expected to be, as the driver reads it: on a job charged per
 * kg, the kg it was booked at — it usually has no m², and the card read
 * "m² not given" (30 Nov live check) — else the booked m². As the weights
 * screen shows it.
 */
export function formatExpectedLoad(job: {
  chargedPerKg: boolean;
  expectedWeightKg: number | null;
  expectedAreaM2: number;
}): string {
  return job.chargedPerKg && job.expectedWeightKg !== null
    ? formatWeight(job.expectedWeightKg)
    : formatBookedArea(job.expectedAreaM2);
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
