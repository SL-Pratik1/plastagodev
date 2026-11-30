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
