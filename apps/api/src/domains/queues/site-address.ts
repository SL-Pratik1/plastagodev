/**
 * A purchase order's site address, as a street address the job can use.
 *
 * ── Why ─────────────────────────────────────────────────────────────────────
 * Builders' order systems print the street number of a house that is not
 * built yet in brackets: "Lot 444 (#37) Fifth Street". The extractor reads that
 * faithfully, so "(#37) Fifth Street" became the job's address line — on the
 * run sheet, the invoice and the driver's map search (Matthew, 16 Dec: the site
 * address on extracted purchase orders is "not extracting correctly").
 *
 * The number inside is the street number, so it is kept and the brackets and
 * hash are dropped: "37 Fifth Street". Anything else is left exactly as read.
 */
export function tidySiteAddress(value: string | null): string | null {
  if (value === null) return null;

  const tidied = value
    // "(#37)", "( # 37 )", "(#12A)", "(#3-5)" → the number; "(#)" → nothing.
    .replace(
      /\(\s*#\s*(\d+[a-z]?(?:\s*[-–/]\s*\d+[a-z]?)?)?\s*\)/gi,
      (_match, number?: string) => (number ?? '').replace(/\s+/g, ''),
    )
    // A bare "#37" at the start, without the brackets.
    .replace(/^#\s*(?=\d)/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return tidied === '' ? null : tidied;
}
