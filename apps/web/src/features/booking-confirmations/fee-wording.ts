import { formatBookingFee } from '@plastago/shared';

/**
 * A fee in a sentence — "a $120 futile fee", "the $97.50 futile fee" — or,
 * with no amount to quote, "a futile fee".
 *
 * ── Why the amount is never typed into the copy any more ──────────────────
 * "$120" and "$90" were written into half a dozen screens (client, 7 Dec).
 * The charges are set in Settings → Pricing and a rate card can give one
 * customer its own price, so the copy promised one amount and the invoice
 * said another. Every screen now says the amount it was given: the job's own
 * charge, the customer's card, or the standard price — and, with none, leaves
 * the amount out rather than say "$0".
 *
 * `amount` is an ex GST decimal string ("120.00"); the money is shown the way
 * the booking form shows it — "$120", "$97.50" — via the same helper.
 */
export function feePhrase(
  article: 'a' | 'the' | 'A' | 'The',
  amount: string | null | undefined,
  noun: string,
): string {
  const shown = formatBookingFee(amount);
  return shown === null ? `${article} ${noun}` : `${article} ${shown} ${noun}`;
}
