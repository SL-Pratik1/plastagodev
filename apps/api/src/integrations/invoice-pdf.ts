import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Invoice, InvoiceLayout, InvoiceTemplate } from '@plastago/shared';
import { logger } from '../lib/logger.js';
import {
  A4,
  CONTENT_WIDTH,
  HAIRLINE,
  INK,
  MARGIN,
  MUTED,
  PAPER_TINT,
  advance,
  drawLetterheadHeader,
  embedFooterBadge,
  formatDate,
  link,
  paragraph,
  parseHex,
  rule,
  text,
  wrap,
  type Ctx,
  type Letterhead,
} from './pdf-primitives.js';

const log = logger.child({ module: 'invoice-pdf' });

/**
 * The invoice PDF (M7.5, M7.6).
 *
 * ── Why this draws rather than renders HTML ───────────────────────────────
 * §6A.6 originally said "server-side from HTML+CSS", which means a headless
 * browser. That was reconsidered deliberately: it puts Chromium (~300MB) and a
 * second process model into the API container, for a document that is a
 * header, a table and a totals block. `pdf-lib` draws it in-process with no
 * binary and no sandbox to keep patched.
 *
 * The cost of that choice is that layout is arithmetic, not CSS — so the
 * arithmetic is isolated HERE, in a handful of primitives, and the five
 * templates are declarative configuration on top of them. A new template is a
 * row in the database, not a new document.
 *
 * ── The one rule this file must never break ───────────────────────────────
 * ⚠️ It renders what it is GIVEN. It does not look up a rate, re-derive a
 * total, or ask what the current settings are. Every figure arrives already
 * decided, because a PDF that recomputed anything could disagree with the
 * invoice it claims to be — and the customer holds the copy that disagrees.
 */

/**
 * What the renderer needs, gathered by the caller.
 *
 * Deliberately a flat snapshot rather than ids to look up: see the note above.
 * `branding` is the invoicing settings as they were when the PDF was produced,
 * and `logo` is bytes already fetched from storage — this module performs no
 * I/O of its own beyond building the document.
 */
export interface InvoicePdfInput {
  invoice: Invoice;
  template: InvoiceTemplate;
  branding: Letterhead;
  /** Printed in front of the number. Presentation only — see the settings note. */
  invoiceNumberPrefix: string;
  /** PNG or JPEG bytes, or null to print the company name as text instead. */
  logo: Uint8Array | null;
  /** The brand's GBCA badge image — printed only while its switch is on. */
  gbcaBadge: Uint8Array | null;
  /** The public link to the job's photos, or null for an invoice with no job. */
  photoLink: string | null;
  /** M7.5 — the job's site and collection date, for the `detailed` layout. */
  jobContext: {
    siteName: string | null;
    addressLine: string | null;
    suburb: string | null;
    collectedOn: string | null;
    recoveredWeightKg: number | null;
    expectedAreaM2: number | null;
    /**
     * Whether this customer is shown the job's kg (7 Dec) — `customerSeesWeight`.
     * Every bagged job is weighed now, so a template that prints weight must
     * still leave it off for a customer shown square metres only. Left out
     * only by the office's sample preview, which shows what the layout prints.
     */
    weightShown?: boolean;
  } | null;
}

/* ── Money and dates ──────────────────────────────────────────────────────── */

/**
 * `"1234.5"` → `"$1,234.50"`.
 *
 * ⚠️ Formats a decimal STRING and never parses it into a float. These figures
 * arrive as decimal strings precisely because a double cannot hold them
 * exactly, and turning one into a Number here to add a comma would undo that
 * at the last possible moment — on the document the customer keeps.
 */
export function formatMoney(value: string): string {
  const negative = value.trim().startsWith('-');
  const [whole = '0', fraction = ''] = value.trim().replace(/^-/, '').split('.');

  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const cents = `${fraction}00`.slice(0, 2);

  return `${negative ? '-' : ''}$${grouped}.${cents}`;
}

/** `2026-09-11` → `11 Sep 2026`. Unambiguous for an Australian reader. */

/**
 * Whether this template's layout prints the RCTI wording.
 *
 * ⚠️ An RCTI is a different legal document: the RECIPIENT raises it, and the
 * ATO requires it to say so. Printing "Tax Invoice" on one, or omitting the
 * agreement statement, makes it invalid — so the heading is derived from the
 * layout rather than being a free-text field somebody could mistype.
 */
function headingFor(layout: InvoiceLayout, kind: Invoice['kind']): string {
  if (layout === 'rcti') return 'RECIPIENT CREATED TAX INVOICE';
  return kind === 'additional-charges' ? 'TAX INVOICE — ADDITIONAL CHARGES' : 'TAX INVOICE';
}

export async function renderInvoicePdf(input: InvoicePdfInput): Promise<Buffer> {
  const { invoice, template } = input;

  const doc = await PDFDocument.create();
  doc.setTitle(`Invoice ${input.invoiceNumberPrefix}${String(invoice.invoiceNumber)}`);
  doc.setProducer('PlastaGo');
  doc.setCreator('PlastaGo');

  const page = doc.addPage([A4.width, A4.height]);

  const ctx: Ctx = {
    doc,
    page,
    y: A4.height - MARGIN,
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    accent: parseHex(template.accentColour),
    pages: [page],
  };

  await drawHeader(ctx, input);
  drawParties(ctx, input);
  drawMeta(ctx, input);

  if (template.layout === 'detailed') drawJobContext(ctx, input);

  drawLines(ctx, input);
  drawTotals(ctx, input);
  drawPhotoLink(ctx, input);
  drawPayment(ctx, input);
  await drawFooter(ctx, input);

  const bytes = await doc.save();
  log.info(
    { invoiceId: invoice.id, layout: template.layout, pages: ctx.pages.length },
    'invoice pdf rendered',
  );

  return Buffer.from(bytes);
}

/**
 * Matt's layout (2 Nov): the document type and number on the left, the
 * brand's logo and company lines on the right — the same header the
 * certificate prints. See `drawLetterheadHeader`.
 */
async function drawHeader(ctx: Ctx, input: InvoicePdfInput): Promise<void> {
  await drawLetterheadHeader(ctx, {
    titleLines: [headingFor(input.template.layout, input.invoice.kind)],
    reference: `${input.invoiceNumberPrefix}${String(input.invoice.invoiceNumber)}`,
    letterhead: input.branding,
    logo: input.logo,
  });
}

/**
 * Who is being billed, on the left.
 *
 * There is no "FROM" box any more (Matt, 2 Nov): the letterhead above already
 * says who issued the invoice, with the ABN beside the company name.
 */
function drawParties(ctx: Ctx, input: InvoicePdfInput): void {
  text(ctx, 'BILL TO', { size: 7.5, font: ctx.bold, colour: MUTED });
  advance(ctx, 12);

  text(ctx, input.invoice.accountName, { size: 9.5, font: ctx.bold });
  advance(ctx, 22);
}

function drawMeta(ctx: Ctx, input: InvoicePdfInput): void {
  const { invoice } = input;

  /*
   * The four facts an accounts payable clerk matches on.
   *
   * The PO number is first and always present, even as a dash: an invoice
   * whose PO cannot be found is the single most common reason one gets
   * rejected (Matt, 9:56), and a clerk should not have to hunt for it.
   */
  const fields: Array<[string, string]> = [
    ['Purchase order', invoice.poNumber ?? '—'],
    ['Issued', formatDate(invoice.issuedOn)],
    ['Due', formatDate(invoice.dueOn)],
    ['Job', invoice.jobNumber === null ? '—' : String(invoice.jobNumber)],
  ];

  const boxTop = ctx.y;
  const boxHeight = 34;

  ctx.page.drawRectangle({
    x: MARGIN,
    y: boxTop - boxHeight + 10,
    width: CONTENT_WIDTH,
    height: boxHeight,
    color: PAPER_TINT,
  });

  const columnWidth = CONTENT_WIDTH / fields.length;

  fields.forEach(([label, value], index) => {
    const x = MARGIN + 10 + columnWidth * index;
    ctx.y = boxTop - 2;
    text(ctx, label.toUpperCase(), { x, size: 6.5, font: ctx.bold, colour: MUTED });
    ctx.y = boxTop - 15;
    text(ctx, value, { x, size: 9.5, font: ctx.bold });
  });

  ctx.y = boxTop - boxHeight;
  advance(ctx, 22);
}

/** M7.5 — the `detailed` layout names the site the work happened at. */
function drawJobContext(ctx: Ctx, input: InvoicePdfInput): void {
  const job = input.jobContext;
  if (!job) return;

  text(ctx, 'COLLECTION', { size: 7.5, font: ctx.bold, colour: MUTED });
  advance(ctx, 13);

  const site = [job.siteName, job.addressLine, job.suburb]
    .filter((part) => part !== null && part.trim() !== '')
    .join(', ');

  if (site !== '') {
    text(ctx, site, { size: 9 });
    advance(ctx, 12);
  }

  const measured: string[] = [];
  if (job.collectedOn) measured.push(`Collected ${formatDate(job.collectedOn)}`);
  if (job.expectedAreaM2 !== null) measured.push(`${String(job.expectedAreaM2)} m²`);
  // Only where the template prints weight AND this customer is shown the kg
  // (7 Dec) — and a blank "0 kg" invites a query.
  if (input.template.showsWeight && job.weightShown !== false && job.recoveredWeightKg !== null) {
    measured.push(`${String(job.recoveredWeightKg)} kg recovered`);
  }

  if (measured.length > 0) {
    text(ctx, measured.join('  ·  '), { size: 9, colour: MUTED });
    advance(ctx, 12);
  }

  advance(ctx, 10);
}

function drawLines(ctx: Ctx, input: InvoicePdfInput): void {
  const { invoice, template } = input;

  /*
   * The `compact` layout drops the per-unit columns.
   *
   * High-volume accounts get one line per job and never read the rate; the
   * columns are noise on a document somebody scans for a total. Every other
   * layout keeps them, because "2 bags at $30 each = $60" is the thing
   * TransVirtual cannot print and Matt asked for.
   */
  const showsUnits = template.layout !== 'compact';

  const amountRight = MARGIN + CONTENT_WIDTH;
  const rateRight = amountRight - 80;
  const qtyRight = rateRight - 60;
  const descriptionWidth = (showsUnits ? qtyRight - 8 : amountRight - 90) - MARGIN;

  /* Header row. */
  text(ctx, 'DESCRIPTION', { size: 7.5, font: ctx.bold, colour: MUTED });
  if (showsUnits) {
    text(ctx, 'QTY', { size: 7.5, font: ctx.bold, colour: MUTED, rightAt: qtyRight });
    text(ctx, 'RATE', { size: 7.5, font: ctx.bold, colour: MUTED, rightAt: rateRight });
  }
  text(ctx, 'AMOUNT', { size: 7.5, font: ctx.bold, colour: MUTED, rightAt: amountRight });

  advance(ctx, 8);
  rule(ctx);
  advance(ctx, 14);

  for (const line of invoice.lines) {
    const wrapped = wrap(line.description, ctx.regular, 9.5, descriptionWidth);
    const [first = '', ...rest] = wrapped;

    text(ctx, first, { size: 9.5 });
    if (showsUnits) {
      // Quantities print as typed — `2`, not `2.00`. A bag count with cents on
      // it reads as a rounding error.
      text(ctx, String(line.quantity), { size: 9.5, rightAt: qtyRight });
      text(ctx, formatMoney(line.unitRate), { size: 9.5, rightAt: rateRight });
    }
    text(ctx, formatMoney(line.amount), { size: 9.5, rightAt: amountRight });
    advance(ctx, 13);

    for (const continued of rest) {
      text(ctx, continued, { size: 9.5, colour: MUTED });
      advance(ctx, 12);
    }

    /*
     * Who raised it, where a driver did (M2.7).
     *
     * The evidence trail for an additional charge: a contamination fee with
     * no name against it is the one a builder rings up about.
     */
    if (line.raisedBy !== null && line.raisedBy.trim() !== '') {
      text(ctx, `Raised by ${line.raisedBy}`, { size: 7.5, colour: MUTED });
      advance(ctx, 12);
    }

    advance(ctx, 3);
  }

  rule(ctx);
  advance(ctx, 16);
}

function drawTotals(ctx: Ctx, input: InvoicePdfInput): void {
  const { invoice } = input;

  const right = MARGIN + CONTENT_WIDTH;
  const labelRight = right - 110;

  const rows: Array<[string, string, boolean]> = [
    ['Subtotal (ex GST)', formatMoney(invoice.subtotalExGst), false],
    ['GST', formatMoney(invoice.gst), false],
    ['Total (inc GST)', formatMoney(invoice.totalIncGst), true],
  ];

  for (const [label, value, emphasised] of rows) {
    if (emphasised) {
      advance(ctx, 4);
      ctx.page.drawLine({
        start: { x: labelRight - 40, y: ctx.y + 10 },
        end: { x: right, y: ctx.y + 10 },
        thickness: 0.75,
        color: HAIRLINE,
      });
      advance(ctx, 4);
    }

    text(ctx, label, {
      size: emphasised ? 10.5 : 9.5,
      font: emphasised ? ctx.bold : ctx.regular,
      colour: emphasised ? INK : MUTED,
      rightAt: labelRight,
    });
    text(ctx, value, {
      size: emphasised ? 11.5 : 9.5,
      font: emphasised ? ctx.bold : ctx.regular,
      colour: emphasised ? ctx.accent : INK,
      rightAt: right,
    });

    advance(ctx, emphasised ? 20 : 14);
  }

  /*
   * Paid, where it is.
   *
   * Stated on the document rather than left to the email, because a PDF gets
   * filed and forwarded long after the email is gone — and "is this one
   * still outstanding?" is the question the file is opened to answer.
   */
  if (invoice.paidAt !== null) {
    text(ctx, 'PAID IN FULL', { size: 10, font: ctx.bold, colour: ctx.accent, rightAt: right });
    advance(ctx, 18);
  }

  advance(ctx, 6);
}

/** Largest first: the photo line's size, and how far it may shrink to stay on one line. */
const PHOTO_LINK_SIZES = [8.5, 8, 7.5] as const;

/**
 * Where the job's photos can be seen, between two rules (Matt, 2 Nov).
 *
 * A public link — no login — so the accounts clerk who receives the invoice,
 * not only somebody with a portal account, can check the collection before
 * paying for it. Only for an invoice raised against a job: a sundry invoice
 * has no photos to point at.
 */
function drawPhotoLink(ctx: Ctx, input: InvoicePdfInput): void {
  const url = input.photoLink;
  if (url === null) return;

  rule(ctx);
  advance(ctx, 14);

  const label = 'Photos for this job are available at: ';
  const centredAt = (width: number) => MARGIN + Math.max(0, (CONTENT_WIDTH - width) / 2);

  /*
   * One line, as Matt drew it — shrinking a touch first, because the real
   * address (https://erp.plastago.com.au/photos/ + 43 characters) is a few
   * points wider than the page at 8.5pt. Only a link that will not fit even
   * then drops the address onto its own line rather than over the margin.
   */
  const size = PHOTO_LINK_SIZES.find(
    (candidate) => ctx.bold.widthOfTextAtSize(label + url, candidate) <= CONTENT_WIDTH,
  );

  if (size !== undefined) {
    const x = centredAt(ctx.bold.widthOfTextAtSize(label + url, size));
    text(ctx, label + url, { size, font: ctx.bold, x });
    const labelWidth = ctx.bold.widthOfTextAtSize(label, size);
    link(ctx, url, { x: x + labelWidth, width: ctx.bold.widthOfTextAtSize(url, size), size });
    advance(ctx, 10);
  } else {
    const [largest] = PHOTO_LINK_SIZES;
    text(ctx, label.trim(), {
      size: largest,
      font: ctx.bold,
      x: centredAt(ctx.bold.widthOfTextAtSize(label.trim(), largest)),
    });
    advance(ctx, 12);
    const urlWidth = ctx.bold.widthOfTextAtSize(url, largest);
    text(ctx, url, { size: largest, font: ctx.bold, x: centredAt(urlWidth) });
    link(ctx, url, { x: centredAt(urlWidth), width: urlWidth, size: largest });
    advance(ctx, 10);
  }

  rule(ctx);
  advance(ctx, 18);
}

function drawPayment(ctx: Ctx, input: InvoicePdfInput): void {
  const { branding } = input;

  const hasBank = branding.bankBsb.trim() !== '' && branding.bankAccount.trim() !== '';
  if (!hasBank && branding.paymentTermsText.trim() === '') return;

  // The photo link already drew the rule above when there is one.
  if (input.photoLink === null) {
    rule(ctx);
    advance(ctx, 16);
  }

  text(ctx, 'PAYMENT', { size: 7.5, font: ctx.bold, colour: MUTED });
  advance(ctx, 13);

  if (hasBank) {
    /*
     * The account NAME is printed with the numbers, not instead of them.
     *
     * A BSB and account number alone will send money to whatever account
     * matches — banks do not verify the name, but the payer's own system
     * often asks for it, and an invoice that omits it generates a phone call.
     */
    const bankLine = [
      branding.bankAccountName,
      `BSB ${branding.bankBsb}`,
      `Acct ${branding.bankAccount}`,
    ]
      .filter((part) => part.trim() !== '')
      .join('   ·   ');

    text(ctx, bankLine, { size: 9.5, font: ctx.bold });
    advance(ctx, 14);
  }

  /*
   * The brand's own wording — "Payment due within 7 days of the invoice date.
   * Please quote the invoice number as your reference." It replaces the line
   * this used to add itself (Matt, 2 Nov), so the office says it once, in its
   * own words, in Settings → Brands.
   */
  paragraph(ctx, paymentWording(branding.paymentTermsText, input.invoice.paymentTermsDays), {
    size: 8.5,
    colour: MUTED,
  });
  advance(ctx, 4);
}

/**
 * The brand's wording with `{days}` filled in from THIS invoice's terms — the
 * same days its due date was worked out from (3 Nov).
 *
 * The wording is the brand's, the terms are the customer's: printed as typed,
 * "within 7 days" sat under a 30-day customer's due date, and the one tax
 * invoice said both.
 */
export function paymentWording(text: string, days: number): string {
  return text.replace(/\{\s*days\s*\}/gi, String(days));
}

async function drawFooter(ctx: Ctx, input: InvoicePdfInput): Promise<void> {
  const { branding, template } = input;

  /*
   * The footer is drawn at a FIXED height on every page rather than after the
   * content, so a two-page invoice does not end with a footer floating in the
   * middle of page two.
   */
  const footerY = 56;

  const drawBadge = await embedFooterBadge(ctx, branding.showGbcaBadge ? input.gbcaBadge : null);

  for (const [index, page] of ctx.pages.entries()) {
    page.drawLine({
      start: { x: MARGIN, y: footerY + 22 },
      end: { x: MARGIN + CONTENT_WIDTH, y: footerY + 22 },
      thickness: 0.5,
      color: HAIRLINE,
    });

    drawBadge?.(page, footerY + 16);

    if (branding.footerText.trim() !== '') {
      /*
       * One line, CENTRED between the badge and the page number. A long
       * paragraph typed into it is clipped here rather than allowed to climb
       * the page.
       */
      const [line = ''] = wrap(branding.footerText, ctx.regular, 8, CONTENT_WIDTH - 2 * 130);
      const width = ctx.regular.widthOfTextAtSize(line, 8);
      page.drawText(line, {
        x: MARGIN + (CONTENT_WIDTH - width) / 2,
        y: footerY + 8,
        size: 8,
        font: ctx.regular,
        color: MUTED,
      });
    }

    /*
     * ⚠️ "Page 1 of 1" is printed even on a single-page invoice, on purpose.
     * It is how a recipient knows nothing was lost in a fax, a scan or a
     * print job — which is still how a proportion of these are handled.
     */
    const stamp = `Page ${String(index + 1)} of ${String(ctx.pages.length)}`;
    page.drawText(stamp, {
      x: MARGIN + CONTENT_WIDTH - ctx.regular.widthOfTextAtSize(stamp, 8),
      y: footerY + 8,
      size: 8,
      font: ctx.regular,
      color: MUTED,
    });
  }

  /*
   * The RCTI declaration, on the last page only.
   *
   * Required wording: an RCTI is valid only where both parties have agreed in
   * writing that the recipient raises it and the supplier does not. Omitting
   * this makes the document fail an ATO review, so it is not optional and not
   * editable.
   */
  if (template.layout === 'rcti') {
    const last = ctx.pages[ctx.pages.length - 1];
    last?.drawText(
      'The recipient and the supplier declare that this is a recipient created tax invoice.',
      { x: MARGIN, y: footerY - 16, size: 7, font: ctx.regular, color: MUTED },
    );
  }
}
