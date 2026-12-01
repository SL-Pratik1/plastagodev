/**
 * The invoice-number half of an invoice search (1 Dec live QA): PART of a
 * number finds it — "4108", "104108" or "PGE-104108" — not only all of it.
 *
 * Only for a term shaped like an invoice number (an optional letter prefix,
 * then digits). Otherwise "30Test" would bring back every invoice whose number
 * happens to contain 30. The stored number is a bare integer, so it is matched
 * as text. Shared by the office's invoice list and the portal's, so the two
 * find the same invoice by the same thing.
 */
export function invoiceNumberClauses(term: string): Array<Record<string, unknown>> {
  const shaped = /^[a-z]{0,6}[-\s#]*(\d{1,12})$/i.exec(term.trim());
  const digits = shaped?.[1];
  if (!digits) return [];
  return [{ $expr: { $regexMatch: { input: { $toString: '$invoiceNumber' }, regex: digits } } }];
}
