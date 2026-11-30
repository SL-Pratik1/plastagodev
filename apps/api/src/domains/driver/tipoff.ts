import type { LoadType, TipOffReconciliation } from '@plastago/shared';

/**
 * M4.4 — apportioning a weighbridge docket across the stops on a run.
 *
 * ── The rule, in Matt's words ─────────────────────────────────────────────
 * 56:11: *"we want to split the remaining weight left over over those two jobs
 * **based on how big they are**. So let's say one's 1000 square meters and one's
 * 500 square meters. We want to give 2/3 of the weight left over to that 1000
 * square meter job and 1/3 of that weight left over to the 500 square meter
 * job."*
 *
 * So:
 *   1. Bagged jobs were weighed on the crane scale. Those figures are ACTUAL.
 *   2. Subtract them from the weighbridge total. What remains is everything the
 *      truck hand-loaded.
 *   3. Split that remainder across the hand-load stops in proportion to their
 *      m² — not equally.
 *
 * ── Why this is a pure function ───────────────────────────────────────────
 * These numbers end up on diversion certificates (M9.5 · F52) and EPA RRO14
 * records. They must be identical for the PWA and the Flutter app, reproducible
 * from stored inputs a year later, and testable without a database. Nothing in
 * here reads the clock, the network or Mongo.
 *
 * ⚠️ An equal split would put the same tonnage on a garage and a two-storey
 * house. That figure is printed on a certificate with the customer's name on it.
 */

export interface ReconciliationStop {
  jobId: string;
  jobNumber: number;
  siteName: string;
  loadType: LoadType;
  /**
   * The job's size, as recorded in the office before the truck left.
   *
   * ⚠️ Null when nobody has supplied it — the fixed-price builder's case (Matt,
   * 31:22: *"with this customer, you won't know square meters."*). Null is NOT
   * zero here: a null stop is excluded from the split entirely, whereas a zero
   * would claim a share of nothing and quietly hand its tonnage to everyone
   * else on the run.
   */
  expectedAreaM2: number | null;
  /** From the crane scale. Null on a hand load — there is no bag to lift. */
  craneScaleKg: number | null;
  /**
   * Charged per kg (27 Nov). Its m² is optional at booking — "for the record
   * only" — so it often has none and cannot share the leftover by size. It
   * still has a figure to bill on: the kg it was booked at. So a per-kg stop
   * with no m² keeps that, and never makes the docket unrecordable the way an
   * unsized stop with nothing to bill on does. Left out = false.
   */
  chargedPerKg?: boolean;
}

export interface ReconciliationInput {
  runId: string;
  runName: string;
  date: string;
  /** The weighbridge figure the driver just read off the docket. */
  totalKg: number;
  /** Only the COLLECTED stops — see `stopsForReconciliation`. */
  stops: readonly ReconciliationStop[];
  /** Stops still to collect: listed for the driver, never given a share. */
  openStops?: ReadonlyArray<{ jobId: string; jobNumber: number; siteName: string }>;
}

/**
 * Weights are recorded to the kilogram. Carrying fractions would imply the
 * weighbridge measured them, and they would not survive a round trip through a
 * certificate anyway.
 */
function roundKg(value: number): number {
  return Math.round(value);
}

/**
 * How far the weighbridge may differ from the crane scale when there is
 * nowhere to put the difference.
 *
 * ── Why a tolerance exists at all ─────────────────────────────────────────
 * Two scales never agree to the kilogram: a weighbridge reads in 20 kg steps,
 * and a crane scale moves with the bag's swing. On a run where every stop was
 * bagged and weighed, the docket and the crane total differ by a little every
 * time, and there is no hand-load stop to take the difference. With no
 * tolerance, such a run could only be tipped off when the two agreed exactly —
 * which is never — so it could not be closed, and its jobs never reached a
 * certificate. (This became reachable once `loadType` was actually stored;
 * before that every stop reconciled as a hand load.)
 *
 * Inside the tolerance the crane figures stand exactly as weighed — they are
 * measurements of each bag — and the difference goes to no job. Outside it the
 * docket is still refused, because that is a typing mistake, not scale drift.
 */
const SCALE_TOLERANCE = { minimumKg: 20, fraction: 0.05 } as const;

function withinScaleTolerance(differenceKg: number, totalKg: number): boolean {
  return (
    Math.abs(differenceKg) <=
    Math.max(SCALE_TOLERANCE.minimumKg, totalKg * SCALE_TOLERANCE.fraction)
  );
}

export function reconcileTipOff(input: ReconciliationInput): TipOffReconciliation {
  /*
   * Only bagged stops that were ACTUALLY weighed count as measured. Everything
   * else — every hand load, and every bagged stop with no crane figure — is
   * still on the truck and still in the docket, so it shares the remainder by
   * size.
   *
   * ⚠️ A bagged stop with no crane figure used to take NO share, and its weight
   * went to the hand loads beside it. That is every bagged stop for an
   * `area-only` account, which is never asked for kilograms: on a test run a
   * 600 m² job took all 1,450 kg while the 823 m² bagged job next to it got
   * none — and was labelled "Actual · Crane scale". The weights screen promises
   * the driver "the tip-off figure still covers the whole load"; this is what
   * keeps that promise, and keeps one builder's tonnage off another's report.
   */
  const weighed = input.stops.filter(
    (stop) => stop.loadType === 'bagged' && stop.craneScaleKg !== null,
  );
  const unweighed = input.stops.filter((stop) => !weighed.includes(stop));

  /*
   * Matt, 16 Nov: "Weighbridge (for jobs weighed by weighbridge only)". A
   * truck that tips off carrying ONE job, not crane-weighed, has weighed that
   * job at the weighbridge: the whole docket is its weight — measured, not a
   * share, and it needs no m² to split by (a hook bin has none).
   */
  const wholeLoad = input.stops.length === 1 && unweighed.length === 1 ? unweighed[0] : undefined;

  const measuredKg = roundKg(weighed.reduce((sum, stop) => sum + (stop.craneScaleKg ?? 0), 0));

  const remainderKg = roundKg(input.totalKg - measuredKg);

  /*
   * The denominator. Stops with no area are excluded rather than counted as
   * zero — see the warning on `expectedAreaM2`.
   */
  const splittable = unweighed.filter(
    (stop) => stop.expectedAreaM2 !== null && stop.expectedAreaM2 > 0,
  );
  const handLoadAreaM2 = splittable.reduce((sum, stop) => sum + (stop.expectedAreaM2 ?? 0), 0);

  /*
   * The unweighed stops with no m² to share by, in two kinds (27 Nov). A
   * per-kg one keeps the kg it was booked at; any other has nothing to stand
   * on, and is what the "add the areas first" refusal is about. A whole load
   * is neither — it needs no m².
   */
  const unsized = wholeLoad ? [] : unweighed.filter((stop) => !splittable.includes(stop));
  const keepsBookedCount = unsized.filter((stop) => stop.chargedPerKg === true).length;

  const assessed = assess({
    totalKg: input.totalKg,
    measuredKg,
    remainderKg,
    handLoadCount: unweighed.length,
    // A whole load needs no split, so no m².
    splittableCount: wholeLoad ? 1 : splittable.length,
    handLoadAreaM2,
    keepsBookedCount,
    needsAreaCount: unsized.length - keepsBookedCount,
  });
  // Nothing collected yet: there is no job this docket's weight could belong to.
  const { looksWrong, warning } =
    input.stops.length === 0
      ? {
          looksWrong: true,
          warning:
            'Nothing on this run has been collected yet. Complete a stop before recording a tip-off.',
        }
      : assessed;

  /*
   * Shares are computed against the exact remainder and rounded per line, then
   * the LAST line absorbs the rounding difference. Rounding each share
   * independently leaves a total that disagrees with the docket by a kilogram
   * or two — and the docket is the audited figure.
   */
  const shares = new Map<string, number>();
  if (!looksWrong && wholeLoad && remainderKg > 0) {
    shares.set(wholeLoad.jobId, remainderKg);
  } else if (!looksWrong && handLoadAreaM2 > 0) {
    let allocated = 0;
    splittable.forEach((stop, index) => {
      const isLast = index === splittable.length - 1;
      const share = isLast
        ? remainderKg - allocated
        : roundKg((remainderKg * (stop.expectedAreaM2 ?? 0)) / handLoadAreaM2);
      shares.set(stop.jobId, share);
      allocated += share;
    });
  }

  return {
    runId: input.runId,
    runName: input.runName,
    date: input.date,
    totalKg: input.totalKg,
    measuredKg,
    remainderKg,
    // Named for the contract; it counts every stop sharing the remainder.
    handLoadJobCount: unweighed.length,
    handLoadAreaM2,
    looksWrong,
    warning,
    lines: input.stops.map((stop) => {
      const imputed = shares.get(stop.jobId) ?? null;

      return {
        jobId: stop.jobId,
        jobNumber: stop.jobNumber,
        siteName: stop.siteName,
        loadType: stop.loadType,
        // The contract's `areaM2` is non-nullable, and 0 is the honest reading
        // of "no area supplied" for DISPLAY. The split above already excluded
        // it, so this zero cannot leak into an apportionment.
        areaM2: stop.expectedAreaM2 ?? 0,
        measuredKg: stop.loadType === 'bagged' ? stop.craneScaleKg : null,
        imputedKg: imputed,
        shareOfRemainder:
          imputed !== null && remainderKg > 0 ? imputed / remainderKg : imputed !== null ? 0 : null,
        wholeLoad: wholeLoad !== undefined && wholeLoad.jobId === stop.jobId && imputed !== null,
        // A per-kg job given no share stays on its booked kg (27 Nov).
        keepsBookedKg:
          !looksWrong &&
          stop.chargedPerKg === true &&
          imputed === null &&
          !weighed.includes(stop),
      };
    }),
    openStops: (input.openStops ?? []).map((stop) => ({ ...stop })),
  };
}

/**
 * Whether this docket makes sense, and what to tell the driver if not.
 *
 * ── Why the driver sees this before committing ────────────────────────────
 * A wildly wrong imputed figure almost always means a mistyped crane weight,
 * and the driver is still standing at the weighbridge. Catching it here costs
 * them ten seconds; catching it at month end means unpicking a certificate.
 */
function assess(input: {
  totalKg: number;
  measuredKg: number;
  remainderKg: number;
  handLoadCount: number;
  splittableCount: number;
  handLoadAreaM2: number;
  /** Unweighed per-kg stops with no m²: they stay on their booked kg. */
  keepsBookedCount: number;
  /** Unweighed stops with no m² and nothing else to bill on. */
  needsAreaCount: number;
}): { looksWrong: boolean; warning: string | null } {
  const differenceKg = Math.abs(input.remainderKg);

  // Measured more than the weighbridge saw.
  if (input.remainderKg < 0) {
    /*
     * With nothing hand-loaded, a small overshoot is the two scales
     * disagreeing — see `SCALE_TOLERANCE`. With hand loads on the run it is
     * never that: they would have to weigh less than nothing.
     */
    if (input.handLoadCount === 0 && withinScaleTolerance(input.remainderKg, input.totalKg)) {
      return {
        looksWrong: false,
        warning: `The crane weights come to ${String(input.measuredKg)} kg, ${String(differenceKg)} kg more than the weighbridge total of ${String(input.totalKg)} kg. That is within the normal difference between the two scales, so the crane weights stand.`,
      };
    }

    // Something was typed wrong, and committing it would put negative weight
    // on a certificate.
    return {
      looksWrong: true,
      warning: `The crane weights add up to ${String(input.measuredKg)} kg, which is more than the weighbridge total of ${String(input.totalKg)} kg. Check the docket and the bag weights.`,
    };
  }

  // Weight to share out, but nobody to share it with.
  if (input.remainderKg > 0 && input.handLoadCount === 0) {
    if (withinScaleTolerance(input.remainderKg, input.totalKg)) {
      return {
        looksWrong: false,
        warning: `The weighbridge total is ${String(differenceKg)} kg more than the crane weights. That is within the normal difference between the two scales, so the crane weights stand and the ${String(differenceKg)} kg is not given to any job.`,
      };
    }

    return {
      looksWrong: true,
      warning: `There is ${String(input.remainderKg)} kg left after the bagged jobs, but no hand-load stops on this run to attribute it to. Check the docket and the bag weights.`,
    };
  }

  /*
   * Unweighed stops exist but none carries an area, so there is no basis for a
   * proportional split. Refusing beats splitting equally: an equal share is a
   * different claim, and it would be indistinguishable from a real one later.
   */
  if (
    input.remainderKg > 0 &&
    input.handLoadCount > 0 &&
    input.splittableCount === 0 &&
    input.needsAreaCount > 0
  ) {
    return {
      looksWrong: true,
      warning:
        'None of the stops without a crane weight has an expected m², so the leftover weight cannot be split by size. Add the areas in the office first.',
    };
  }

  /*
   * Every stop that could not share is charged per kg (27 Nov). Each keeps the
   * kg it was booked at, so nothing is left unbillable: the docket is recorded
   * — a driver is never stuck at the weighbridge over an m² the booking form
   * called optional — and the leftover goes to no job, as in the scales case.
   */
  if (input.remainderKg > 0 && input.handLoadCount > 0 && input.splittableCount === 0) {
    return {
      looksWrong: false,
      warning: `${keptOnBookedKg(input.keepsBookedCount)} The ${String(input.remainderKg)} kg left over is not given to any job.`,
    };
  }

  // Not fatal, but worth saying: some stops will get nothing.
  if (input.splittableCount > 0 && input.splittableCount < input.handLoadCount) {
    const missing = input.needsAreaCount;
    const excluded =
      missing === 0
        ? null
        : `${String(missing)} ${missing === 1 ? 'stop' : 'stops'} without a crane weight ${missing === 1 ? 'has' : 'have'} no expected m², so ${missing === 1 ? 'it is' : 'they are'} excluded from the split.`;
    const kept = input.keepsBookedCount === 0 ? null : keptOnBookedKg(input.keepsBookedCount);
    return {
      looksWrong: false,
      warning: [excluded, kept].filter((part) => part !== null).join(' '),
    };
  }

  return { looksWrong: false, warning: null };
}

/** "2 per-kg jobs have no m², so they keep the kg they were booked at." */
function keptOnBookedKg(count: number): string {
  return count === 1
    ? '1 per-kg job has no m², so it keeps the kg it was booked at.'
    : `${String(count)} per-kg jobs have no m², so they keep the kg they were booked at.`;
}
