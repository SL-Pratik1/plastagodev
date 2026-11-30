import { isBigWeightDifference } from '@plastago/shared';
import { describe, expect, it } from 'vitest';
import {
  kgToBill,
  mayReplaceAutomatically,
  waitsForWeighbridge,
  weightAtCompletion,
  weightBillingOf,
  type WeightFacts,
} from '../src/domains/jobs/billed-weight.js';

/**
 * The kg a per-kg job is billed on (Matt, 27 Nov) — the rule, without a
 * database. The red threshold's examples are the ones in the note to Matthew.
 */

function job(overrides: Partial<WeightFacts> = {}): WeightFacts {
  return {
    status: 'completed',
    weightPriced: true,
    onRun: true,
    expectedWeightKg: 200,
    billedWeightKg: null,
    billedWeightSource: null,
    loadType: 'hand-load',
    recoveredWeightKg: null,
    recoveredWeightBasis: null,
    weighingMethod: null,
    weighbridgeAt: null,
    ...overrides,
  };
}

const crane = { loadType: 'bagged', recoveredWeightKg: 205, recoveredWeightBasis: 'actual', weighingMethod: 'crane-scale' } as const;

describe('the red threshold — 25% and 20 kg away (27 Nov)', () => {
  it.each([
    [21, 23, false],
    [21, 210, true],
    [200, 260, true],
    [200, 240, false],
    [200, 250, true],
    [10, 25, false],
    [1000, 1100, false],
    [1000, 1250, true],
    [200, 140, true],
  ])('expected %i kg, billed %i kg → red: %s', (expected, billed, red) => {
    expect(isBigWeightDifference(expected, billed)).toBe(red);
  });

  it('is never red without an expected kg to compare against', () => {
    expect(isBigWeightDifference(null, 900)).toBe(false);
    expect(isBigWeightDifference(0, 900)).toBe(false);
  });
});

describe('what a finished job bills on (rules 1 and 2)', () => {
  it('bills a bagged job on its crane-scale kg', () => {
    expect(weightAtCompletion(job(crane))).toEqual({ kg: 205, source: 'crane-scale' });
  });

  it('bills a hand load on its expected kg', () => {
    expect(weightAtCompletion(job())).toEqual({ kg: 200, source: 'expected' });
  });

  it('never reads a whole-load weighbridge figure as a crane reading', () => {
    expect(weightAtCompletion(job({ ...crane, weighingMethod: 'weighbridge' }))).toEqual({
      kg: 200,
      source: 'expected',
    });
  });

  it('ignores a crane figure on a job the driver called a hand load', () => {
    expect(weightAtCompletion(job({ ...crane, loadType: 'hand-load' }))).toEqual({
      kg: 200,
      source: 'expected',
    });
  });

  it('has nothing to bill with no kg at all (rule 4)', () => {
    expect(weightAtCompletion(job({ expectedWeightKg: null }))).toBeNull();
  });

  it('leaves an office kg alone (rule 6)', () => {
    expect(
      weightAtCompletion(job({ ...crane, billedWeightKg: 190, billedWeightSource: 'office' })),
    ).toBeNull();
    expect(mayReplaceAutomatically('office')).toBe(false);
    expect(mayReplaceAutomatically('weighbridge-split')).toBe(true);
  });

  it('is nothing to a job not charged per kg', () => {
    expect(weightAtCompletion(job({ weightPriced: false }))).toBeNull();
  });
});

describe('the kg it bills now', () => {
  it('is the settled kg, else the booked kg', () => {
    expect(kgToBill({ billedWeightKg: 260, expectedWeightKg: 200 })).toBe(260);
    expect(kgToBill({ billedWeightKg: null, expectedWeightKg: 200 })).toBe(200);
    expect(kgToBill({ billedWeightKg: null, expectedWeightKg: 0 })).toBeNull();
  });
});

describe('waiting for the weighbridge', () => {
  it('waits on a finished hand load whose truck has not tipped off', () => {
    expect(waitsForWeighbridge(job())).toBe(true);
  });

  it('stops waiting once a docket reaches it — share or not', () => {
    expect(waitsForWeighbridge(job({ weighbridgeAt: new Date() }))).toBe(false);
  });

  it('never waits on a crane-weighed job, an office kg, or a job off any run', () => {
    expect(waitsForWeighbridge(job(crane))).toBe(false);
    expect(waitsForWeighbridge(job({ billedWeightSource: 'office', billedWeightKg: 210 }))).toBe(
      false,
    );
    expect(waitsForWeighbridge(job({ onRun: false }))).toBe(false);
  });

  it('is not waiting before the pickup — there is no invoice yet', () => {
    expect(waitsForWeighbridge(job({ status: 'in-transit' }))).toBe(false);
  });
});

describe('the summary the job page and the invoice show', () => {
  it('marks a weighbridge split as an estimate, and red when far from the expected', () => {
    expect(
      weightBillingOf(
        job({ billedWeightKg: 260, billedWeightSource: 'weighbridge-split', weighbridgeAt: new Date() }),
        true,
      ),
    ).toEqual({
      kg: 260,
      source: 'weighbridge-split',
      expectedKg: 200,
      estimated: true,
      bigDifference: true,
      waitingForWeighbridge: false,
      editable: true,
    });
  });

  it('never shows an office kg in red', () => {
    expect(
      weightBillingOf(job({ billedWeightKg: 900, billedWeightSource: 'office' }), true)
        ?.bigDifference,
    ).toBe(false);
  });

  it('is null on a futile job and on one not charged per kg', () => {
    expect(weightBillingOf(job({ status: 'futile' }), true)).toBeNull();
    expect(weightBillingOf(job({ weightPriced: false }), true)).toBeNull();
  });

  it('cannot be edited on a cancelled job', () => {
    expect(weightBillingOf(job({ status: 'cancelled' }), true)?.editable).toBe(false);
  });
});
