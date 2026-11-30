import {
  isBigWeightDifference,
  type BilledWeightSource,
  type JobStatus,
  type LoadType,
  type WeighingMethod,
  type WeightBasis,
  type WeightBilling,
} from '@plastago/shared';
import { craneReadingOf } from '../driver/weight-readings.js';

/**
 * The kg a per-kg job is BILLED on (Matt, 27 Nov) — the one place the rule
 * lives. Pure: no database, no clock.
 *
 *  1. Bagged → the crane-scale kg, weighed on site.
 *  2. Hand loaded → the expected kg at completion; the weighbridge split
 *     replaces it at tip-off (estimated, shown in red).
 *  3. The truck carried only this job → the whole docket (actual).
 *  4. No kg at all → nothing; the invoice waits for Set kg.
 *  5. Far from the expected kg → red, so the office checks it before Send.
 *  6. A kg typed with Set kg is never replaced by an automatic one.
 *
 * Once the invoice that bills it is sent, nothing changes it — the callers
 * enforce that, because only they can see the invoice.
 */

export interface WeightFacts {
  status: JobStatus;
  weightPriced: boolean;
  /** On a run — so a tip-off is coming. An office-completed job off any run never gets one. */
  onRun: boolean;
  expectedWeightKg: number | null;
  billedWeightKg: number | null;
  billedWeightSource: BilledWeightSource | null;
  loadType: LoadType | null;
  recoveredWeightKg: number | null;
  recoveredWeightBasis: WeightBasis | null;
  weighingMethod: WeighingMethod | null;
  weighbridgeAt: Date | null;
}

/** Finished, so its kg is a billing figure rather than a booking one. */
const FINISHED: ReadonlySet<JobStatus> = new Set<JobStatus>(['completed', 'admin-complete']);

export function isFinished(status: JobStatus): boolean {
  return FINISHED.has(status);
}

function positive(kg: number | null): number | null {
  return kg !== null && kg > 0 ? kg : null;
}

/** What the job bills now: its settled kg, else the kg it was booked at. */
export function kgToBill(job: Pick<WeightFacts, 'billedWeightKg' | 'expectedWeightKg'>): number | null {
  return positive(job.billedWeightKg) ?? positive(job.expectedWeightKg);
}

/** The bags' crane-scale kg — only on a load the driver called bagged. */
function craneKg(job: WeightFacts): number | null {
  return job.loadType === 'bagged' ? positive(craneReadingOf(job)) : null;
}

/**
 * What a job should bill on when it is finished, before any weighbridge —
 * or null when the rule leaves it alone (an office figure stands; no kg at all
 * waits for Set kg).
 */
export function weightAtCompletion(
  job: WeightFacts,
): { kg: number; source: BilledWeightSource } | null {
  if (!job.weightPriced || job.billedWeightSource === 'office') return null;
  const crane = craneKg(job);
  if (crane !== null) return { kg: crane, source: 'crane-scale' };
  const expected = positive(job.expectedWeightKg);
  return expected === null ? null : { kg: expected, source: 'expected' };
}

/** Whether an automatic figure may replace the current one. Never an office figure. */
export function mayReplaceAutomatically(source: BilledWeightSource | null): boolean {
  return source !== 'office';
}

/**
 * Hand loaded, finished, on a run, and its truck has not yet been over the
 * weighbridge: billed on its expected kg until it is.
 */
export function waitsForWeighbridge(job: WeightFacts): boolean {
  return (
    job.weightPriced &&
    isFinished(job.status) &&
    job.onRun &&
    job.weighbridgeAt === null &&
    (job.billedWeightSource ?? 'expected') === 'expected' &&
    craneKg(job) === null
  );
}

/** Far from the expected kg on an automatic figure — red, for the office to check. */
export function hasBigDifference(job: WeightFacts): boolean {
  const source = job.billedWeightSource ?? 'expected';
  if (source === 'office' || source === 'expected') return false;
  return isBigWeightDifference(positive(job.expectedWeightKg), kgToBill(job));
}

/**
 * The summary the job page and the invoice show. Null on a job not charged per
 * kg, and on a futile one — it bills only the attendance fee.
 */
export function weightBillingOf(job: WeightFacts, editable: boolean): WeightBilling | null {
  if (!job.weightPriced || job.status === 'futile') return null;
  const source = job.billedWeightSource ?? 'expected';
  return {
    kg: kgToBill(job),
    source,
    expectedKg: positive(job.expectedWeightKg),
    estimated: source === 'weighbridge-split',
    bigDifference: hasBigDifference(job),
    waitingForWeighbridge: waitsForWeighbridge(job),
    editable: editable && job.status !== 'cancelled',
  };
}
