import type { WeighingMethod, WeightBasis } from '@plastago/shared';

/**
 * How a job's stored weight is READ — pure, no database, so the run sheet, the
 * job screen and the tip-off all read it one way.
 */

/** Priced per kg (Matt, 16 Nov) — read off the job's frozen price, as invoicing does. */
export function isChargedPerKg(job: {
  appliedRate?: { weightChargeKind?: string | null } | null;
}): boolean {
  return job.appliedRate?.weightChargeKind === 'per-kg';
}

/**
 * Whether the CUSTOMER is shown a job's kilograms (7 Dec).
 *
 * Matt: *"Bag weights should be recorded on all jobs for our own data. If the
 * customer does not need the data, then they won't receive it."* So every
 * bagged job is weighed now, and the account's `captureMode` no longer says
 * what the driver records — it says what the customer is SHOWN:
 *   • `area-and-weight` — every job's kg, as before;
 *   • `area-only` — none, except on a job charged per kg, whose kg is what
 *     the invoice bills and so is never hidden.
 *
 * ⚠️ The one rule for every customer-facing place — the portal, the emails,
 * the monthly report and its spreadsheet, the invoice PDF and certificates.
 * The office always sees everything; this is never applied on its screens.
 * Applied on the SERVER: a figure a customer may not see is nulled before it
 * leaves, not hidden by the browser.
 *
 * For a query over one account, `customerSeesWeight(captureMode, false)` asks
 * "is every job's kg shown?" — when it is not, only per-kg jobs' are.
 */
export function customerSeesWeight(
  captureMode: string | null | undefined,
  chargedPerKg: boolean,
): boolean {
  return captureMode === 'area-and-weight' || chargedPerKg;
}

/**
 * Whose kilograms a report or certificate counts (7 Dec).
 *  • `every` — the office, or a customer shown m² and kg. As before.
 *  • `per-kg` — a customer shown square metres only: kg only on a job charged
 *    per kg, so a total never includes kg the customer cannot see.
 */
export type WeightShown = 'every' | 'per-kg';

/** `customerSeesWeight` for a query over one account's jobs. */
export function weightShownTo(captureMode: string | null | undefined): WeightShown {
  return customerSeesWeight(captureMode, false) ? 'every' : 'per-kg';
}

/**
 * The job's CRANE-SCALE kg, or null when it has none.
 *
 * Not "any actual weight": since 16 Nov a job alone on the truck is weighed at
 * the weighbridge and is actual too, and reading that as a crane reading would
 * feed an old docket back into the next tip-off as if a bag had been lifted.
 * A job weighed before `weighingMethod` existed has none, and was then only
 * ever actual off the crane — so the basis still decides it there.
 */
export function craneReadingOf(job: {
  recoveredWeightKg: number | null;
  recoveredWeightBasis: WeightBasis | null;
  weighingMethod?: WeighingMethod | null;
}): number | null {
  if (job.recoveredWeightBasis !== 'actual') return null;
  const method = job.weighingMethod ?? null;
  return method === 'crane-scale' || method === null ? job.recoveredWeightKg : null;
}
