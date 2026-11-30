import { BILLED_WEIGHT_SOURCE_LABELS, type WeightBilling } from '@plastago/shared';

const kg = (value: number): string => `${value.toLocaleString('en-AU')} kg`;

/**
 * What a per-kg job is billed on, in one sentence (Matt, 27 Nov) — the same
 * words on the job page and the invoice, so the office reads one story.
 *
 *   "Billed on 260 kg — Weighbridge split, estimated (expected 200 kg)."
 */
export function weightBillingSentence(billing: WeightBilling): string {
  if (billing.kg === null) return 'There is no kg to bill yet — set it with Set kg. ';
  const expected =
    billing.expectedKg !== null && billing.source !== 'expected'
      ? ` (expected ${kg(billing.expectedKg)})`
      : '';
  const why = [
    billing.estimated ? 'It is an estimate — the job’s share of the truck’s weighbridge figure.' : '',
    billing.bigDifference ? 'It is far from the kg it was booked at.' : '',
  ]
    .filter((part) => part !== '')
    .join(' ');
  return `Billed on ${kg(billing.kg)} — ${BILLED_WEIGHT_SOURCE_LABELS[billing.source]}${
    billing.estimated ? ', estimated' : ''
  }${expected}. ${why}${why === '' ? '' : ' '}`;
}

/** Why Send should be confirmed for this invoice, or null (27 Nov). */
export function sendWarning(billing: WeightBilling | null | undefined): string | null {
  if (!billing) return null;
  if (billing.waitingForWeighbridge) {
    return `This job was hand loaded and its truck has not been over the weighbridge yet, so it would be billed on its expected ${billing.kg === null ? 'kg' : kg(billing.kg)}.`;
  }
  if (billing.estimated || billing.bigDifference) return weightBillingSentence(billing).trim();
  return null;
}
