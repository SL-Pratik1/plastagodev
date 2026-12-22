import { pickupName, siteLine } from '@plastago/shared';

/**
 * How an invoice reads once it is in Xero (Matt's Sortd tickets, Dec).
 *
 * Both rules apply ONLY to what is sent to Xero. The invoice PDF and the
 * stored lines are never touched, so a reprint of an invoice stays
 * byte-identical to the one the customer already has.
 */

/**
 * The invoice number exactly as the PDF prints it: "PGE-104123", or the bare
 * number when the brand has no prefix. The same rule as the PDF
 * (`invoice-render.service.ts`) and the job card's invoice label
 * (`charge-change.service.ts`), so the accountant finds in Xero the number
 * printed on the customer's copy.
 */
export function xeroInvoiceNumber(
  prefix: string | null | undefined,
  invoiceNumber: number,
): string {
  const clean = (prefix ?? '').trim();
  return clean === '' ? String(invoiceNumber) : `${clean}-${String(invoiceNumber)}`;
}

/** The job's site, as stored on the job the service-fee charge belongs to. */
export interface ServiceFeeSite {
  lotNumber: string | null;
  addressLine: string | null;
  suburb: string | null;
}

/**
 * The service-fee line as Xero shows it, with the job's site on the end:
 *
 *   stored:  "Service fee — Sydney"
 *   Xero:    "Service Charge - Sydney - Lot 111, 1 Dulwich Place, Camberwell"
 *
 * Built FROM the stored text, so the zone name frozen at quote time (and the
 * item name on an item with its own price, "Service fee — Hook bin — Sydney")
 * is kept. Only the leading "Service fee" is renamed, the long dashes become
 * plain " - ", and the site is added. A missing part is left out rather than
 * printed as "Lot null" or a doubled separator, and a site the text already
 * carries is not added twice.
 */
export function serviceChargeDescription(stored: string, site: ServiceFeeSite | null): string {
  const pieces = stored
    .split(/\s*[—–]\s*/)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '');

  if (pieces[0] !== undefined && /^service fee$/i.test(pieces[0])) pieces[0] = 'Service Charge';

  const where = site
    ? siteLine([pickupName(site.lotNumber ?? '', site.addressLine ?? ''), site.suburb])
    : '';
  const text = pieces.join(' - ');

  if (where === '' || text.toLowerCase().includes(where.toLowerCase())) return text;
  return text === '' ? where : `${text} - ${where}`;
}
