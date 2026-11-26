import { PDFDocument, StandardFonts } from 'pdf-lib';
import { CERTIFICATE_WEIGHING_METHOD_LABELS, siteLine, type Certificate } from '@plastago/shared';
import { todayInSydney } from '../lib/business-day.js';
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
  embedImage,
  formatDate,
  parseHex,
  richParagraph,
  rule,
  text,
  wrap,
  type Ctx,
  type Letterhead,
} from './pdf-primitives.js';

const log = logger.child({ module: 'certificate-pdf' });

/**
 * The Waste Diversion and Recycling Certificate (M9.5 · F52 · W15).
 *
 * ── What this document is for ─────────────────────────────────────────────
 * It is evidence in somebody else's audit. Builders put it into Green Star and
 * NABERS submissions and council Waste Management Plans, and the scope calls it
 * *"the single highest-value differentiator in the build"* — worth more to the
 * customer than the recycling itself. That value is entirely a function of
 * being believed, which is why the method and the docket are on the page and
 * not only in the database.
 *
 * ── The layout is Matt's (2 Nov) ──────────────────────────────────────────
 * Drawn from his mark-up: the invoice's letterhead, "ISSUED TO" beside
 * "COLLECTION", the job size beside the weight in KILOGRAMS, his "Material &
 * recycling outcome" wording, the measurement rows, the signer, and the GBCA
 * badge in the footer. There is still no layout picker — Risk 5 names the
 * WYSIWYG designer *"the biggest single scope trap"* — so a brand chooses the
 * letterhead, colour, badge and wording, and never the arrangement.
 *
 * ⚠️ Like the invoice renderer, this draws what it is GIVEN. It looks nothing
 * up and re-derives nothing. Every figure arrives frozen from the certificate
 * record, because a document that recomputed its own weight could disagree
 * with the copy an assessor is holding.
 */

/** The document type, as Matt set it — two lines on the left of the letterhead. */
const TITLE_LINES = ['WASTE DIVERSION AND', 'RECYCLING CERTIFICATE'] as const;

export interface CertificatePdfInput {
  certificate: Certificate;
  /** The brand the certificate was issued under — its letterhead and colour. */
  branding: Letterhead;
  /** PNG or JPEG bytes, or null to print the company name as text instead. */
  logo: Uint8Array | null;
  /** This year's GBCA badge. Printed only while the brand has it switched on. */
  gbcaBadge: Uint8Array | null;
  /**
   * The "Material & recycling outcome", already resolved — the brand's own
   * wording, or the standard wording in its name. `- ` starts a bullet and
   * `**…**` is bold.
   */
  outcomeText: string;
  /** Who signs, from Settings → Invoicing. An empty name prints no signature block. */
  signer: { name: string; title: string };
  /** An optional scanned signature. Null prints the name over a rule. */
  signature: Uint8Array | null;
}

export async function renderCertificatePdf(input: CertificatePdfInput): Promise<Buffer> {
  const { certificate } = input;

  const doc = await PDFDocument.create();
  doc.setTitle(`Waste Diversion and Recycling Certificate ${certificate.reference}`);
  doc.setSubject(`${formatNumber(certificate.kgDiverted)} kg diverted from landfill`);
  doc.setProducer('PlastaGo');
  doc.setCreator('PlastaGo');

  const page = doc.addPage([A4.width, A4.height]);

  const ctx: Ctx = {
    doc,
    page,
    y: A4.height - MARGIN,
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    // The brand's colour (2 Nov) — the heading, the rule and the weight.
    accent: parseHex(input.branding.colour),
    pages: [page],
  };

  await drawLetterheadHeader(ctx, {
    titleLines: TITLE_LINES,
    reference: certificate.reference,
    subline:
      certificate.issuedAt === null
        ? 'Draft — not issued'
        : // The SYDNEY date: an issue at 9am on the 3rd is 22:00 UTC on the 2nd.
          `Issued ${formatDate(todayInSydney(new Date(certificate.issuedAt)))}`,
    letterhead: input.branding,
    logo: input.logo,
  });
  drawParties(ctx, input);
  drawFigures(ctx, input);
  drawOutcome(ctx, input);
  drawMethod(ctx, input);
  await drawSignature(ctx, input);
  await drawFooter(ctx, input);

  const bytes = await doc.save();
  log.info(
    { certificateId: certificate.id, reference: certificate.reference, pages: ctx.pages.length },
    'certificate pdf rendered',
  );

  return Buffer.from(bytes);
}

/**
 * "ISSUED TO" — the customer and their own address — beside "COLLECTION" —
 * where, when and against which PO the material was collected.
 *
 * Every line is optional and simply omitted when absent. A period-scoped
 * certificate has no single site and no one collection time, and printing a
 * dash against a label on a document going to an assessor reads as missing
 * data rather than as not applicable.
 */
function drawParties(ctx: Ctx, input: CertificatePdfInput): void {
  const { certificate } = input;

  const top = ctx.y;
  const half = CONTENT_WIDTH / 2;
  const leftWidth = half - 16;
  const right = MARGIN + half;

  /* ── Left: who it is for ─────────────────────────────────────────────── */
  text(ctx, 'ISSUED TO', { size: 7.5, font: ctx.bold, colour: MUTED });
  advance(ctx, 12);
  for (const line of wrap(certificate.accountName, ctx.bold, 10, leftWidth)) {
    text(ctx, line, { size: 10, font: ctx.bold });
    advance(ctx, 13);
  }
  for (const line of wrap(certificate.accountAddress ?? '', ctx.regular, 9, leftWidth)) {
    if (line === '') continue;
    text(ctx, line, { size: 9 });
    advance(ctx, 12);
  }
  const leftBottom = ctx.y;

  /* ── Right: the collection ───────────────────────────────────────────── */
  ctx.y = top;
  text(ctx, 'COLLECTION', { size: 7.5, font: ctx.bold, colour: MUTED, x: right });
  advance(ctx, 12);

  // The name already holds the street (21 Oct), so it is said once.
  const site = siteLine([certificate.siteName, certificate.siteAddress]);
  for (const line of wrap(site, ctx.regular, 9, half)) {
    if (line === '') continue;
    text(ctx, line, { size: 9, x: right });
    advance(ctx, 12);
  }

  if (certificate.scope === 'job') {
    const when = [
      certificate.collectedOn === null ? null : formatDate(certificate.collectedOn),
      certificate.collectedAt === null ? null : sydneyTime(certificate.collectedAt),
    ].filter((part): part is string => part !== null);
    if (when.length > 0) {
      text(ctx, `Collected ${when.join('  ·  ')}`, { size: 9, colour: MUTED, x: right });
      advance(ctx, 12);
    }

    const pickup =
      certificate.jobNumber === null ? null : `Pickup #${String(certificate.jobNumber)}`;
    const po = certificate.poNumber === null ? null : `PO: ${certificate.poNumber}`;
    if (pickup !== null || po !== null) {
      if (pickup !== null) text(ctx, pickup, { size: 9, x: right });
      if (po !== null) {
        const after = pickup === null ? 0 : ctx.regular.widthOfTextAtSize(pickup, 9) + 18;
        text(ctx, po, { size: 9, x: right + after });
      }
      advance(ctx, 12);
    }
  } else {
    text(
      ctx,
      `${String(certificate.jobs)} pickups  ·  ${formatDate(certificate.periodFrom)} to ${formatDate(certificate.periodTo)}`,
      { size: 9, x: right },
    );
    advance(ctx, 12);
  }

  // Resume below whichever column ran longer.
  ctx.y = Math.min(leftBottom, ctx.y) - 10;
}

/**
 * The two figures, side by side.
 *
 * ⚠️ BOTH appear, and that is Matt's own requirement (`[C2 18:03]`): *"Your job
 * of X amount of square metres had X amount of waste."* Only the weight is
 * auditable — it came off a scale — but the m² is how the builder recognises
 * which of their jobs this is.
 *
 * Except on a kg-only certificate (Matt, 16 Nov: "There needs to be 2
 * different types of recycling certificates: m² & kg / kg only") — a customer
 * who chose kg only, or pickups with no m² such as a hook bin — which prints
 * the kilograms alone.
 */
function drawFigures(ctx: Ctx, input: CertificatePdfInput): void {
  const { certificate } = input;

  if (certificate.certificateType === 'kg-only') {
    drawKilogramsOnly(ctx, input);
    return;
  }

  const boxHeight = 74;
  const boxTop = ctx.y;

  ctx.page.drawRectangle({
    x: MARGIN,
    y: boxTop - boxHeight,
    width: CONTENT_WIDTH,
    height: boxHeight,
    color: PAPER_TINT,
    borderColor: HAIRLINE,
    borderWidth: 0.75,
  });

  const half = CONTENT_WIDTH / 2;

  ctx.y = boxTop - 22;
  text(ctx, certificate.scope === 'job' ? 'JOB SIZE' : 'TOTAL JOB SIZE', {
    size: 7.5,
    font: ctx.bold,
    colour: MUTED,
    x: MARGIN + 18,
  });
  text(ctx, 'DIVERTED FROM LANDFILL', {
    size: 7.5,
    font: ctx.bold,
    colour: MUTED,
    x: MARGIN + half + 18,
  });

  ctx.y = boxTop - 50;

  /*
   * ⚠️ "Not supplied", never "0 m²".
   *
   * A fixed-price builder's purchase orders carry no area at all (Matt, 31:04),
   * and a zero on this line would tell an assessor they installed no
   * plasterboard — which is a claim, not a gap.
   */
  text(
    ctx,
    certificate.areaM2 === null ? 'Not supplied' : `${formatNumber(certificate.areaM2)} m²`,
    {
      size: certificate.areaM2 === null ? 13 : 20,
      font: ctx.bold,
      colour: certificate.areaM2 === null ? MUTED : INK,
      x: MARGIN + 18,
    },
  );

  // Kilograms, not tonnes (Matt, 2 Nov).
  text(ctx, `${formatNumber(certificate.kgDiverted)} kg`, {
    size: 20,
    font: ctx.bold,
    colour: ctx.accent,
    x: MARGIN + half + 18,
  });

  ctx.y = boxTop - boxHeight - 24;
}

/** The kg-only certificate's figure (16 Nov): the kilograms, on their own. */
function drawKilogramsOnly(ctx: Ctx, input: CertificatePdfInput): void {
  const { certificate } = input;

  const boxHeight = 74;
  const boxTop = ctx.y;

  ctx.page.drawRectangle({
    x: MARGIN,
    y: boxTop - boxHeight,
    width: CONTENT_WIDTH,
    height: boxHeight,
    color: PAPER_TINT,
    borderColor: HAIRLINE,
    borderWidth: 0.75,
  });

  ctx.y = boxTop - 22;
  text(ctx, 'DIVERTED FROM LANDFILL', {
    size: 7.5,
    font: ctx.bold,
    colour: MUTED,
    x: MARGIN + 18,
  });

  ctx.y = boxTop - 50;
  text(ctx, `${formatNumber(certificate.kgDiverted)} kg`, {
    size: 20,
    font: ctx.bold,
    colour: ctx.accent,
    x: MARGIN + 18,
  });

  ctx.y = boxTop - boxHeight - 24;
}

/**
 * "Material & recycling outcome" — the brand's own wording (Matt, 2 Nov).
 *
 * Read line by line: a line starting `- ` is a bullet, a blank line is a gap,
 * any other line is a paragraph; `**…**` is bold anywhere. Validated on the way
 * in to characters the font can print, so this never meets one it cannot.
 */
function drawOutcome(ctx: Ctx, input: CertificatePdfInput): void {
  text(ctx, 'Material & recycling outcome', { size: 10.5, font: ctx.bold });
  advance(ctx, 18);

  for (const line of input.outcomeText.split(/\r?\n/)) {
    if (line.trim() === '') {
      advance(ctx, 4);
      continue;
    }

    const bullet = /^\s*[-•]\s+(.*)$/.exec(line);
    if (bullet) {
      text(ctx, '•', { size: 10, x: MARGIN + 14 });
      richParagraph(ctx, bullet[1] ?? '', { x: MARGIN + 30, size: 10, leading: 14 });
      advance(ctx, 4);
    } else {
      richParagraph(ctx, line.trim(), { size: 10, leading: 14 });
    }
  }

  advance(ctx, 14);
}

/**
 * How the figure was arrived at.
 *
 * ── Why these rows exist at all ───────────────────────────────────────────
 * Without them the weight is an assertion. The crane scale says what left the
 * site and the weighbridge docket says what reached the facility; an assessor
 * who wants to check can quote the docket number. This is the difference
 * between a certificate and a compliment.
 */
function drawMethod(ctx: Ctx, input: CertificatePdfInput): void {
  const { certificate } = input;

  const rows: Array<[string, string]> = [
    // Crane scale or weighbridge (Matt, 16 Nov). Every issued one is weighed.
    ['Method', CERTIFICATE_WEIGHING_METHOD_LABELS[certificate.weighingMethod]],
  ];

  if (certificate.docketNumber !== null && certificate.docketNumber.trim() !== '') {
    rows.push(['Weighbridge docket', certificate.docketNumber]);
  }
  if (certificate.tippedOffAt !== null) {
    rows.push(['Tipped', formatDate(todayInSydney(new Date(certificate.tippedOffAt)))]);
  }

  for (const [label, value] of rows) {
    text(ctx, label, { size: 9, colour: MUTED });
    text(ctx, value, { size: 9, x: MARGIN + 130 });
    advance(ctx, 13);
  }

  advance(ctx, 10);
  rule(ctx);
  advance(ctx, 56);
}

/**
 * The signature block.
 *
 * Both halves are optional. With no name configured nothing is drawn at all —
 * an empty rule with no name under it looks like a document somebody forgot to
 * sign, which is worse than one that does not claim a signature.
 */
async function drawSignature(ctx: Ctx, input: CertificatePdfInput): Promise<void> {
  const { signer } = input;

  if (signer.name.trim() === '') return;

  const image = input.signature ? await embedImage(ctx.doc, input.signature) : null;

  if (image) {
    // Bounded by height so a wide scan and a square one both sit on the rule.
    const height = 30;
    const scaled = image.scale(height / image.height);
    ctx.page.drawImage(image, {
      x: MARGIN,
      y: ctx.y - 4,
      width: Math.min(scaled.width, 180),
      height,
    });
    advance(ctx, 34);
  } else {
    if (input.signature) log.warn('signature image unreadable — printing the name only');
    advance(ctx, 8);
  }

  ctx.page.drawLine({
    start: { x: MARGIN, y: ctx.y },
    end: { x: MARGIN + 180, y: ctx.y },
    thickness: 0.75,
    color: HAIRLINE,
  });

  advance(ctx, 12);
  text(ctx, signer.name, { size: 9, font: ctx.bold });

  if (signer.title.trim() !== '') {
    advance(ctx, 11);
    text(ctx, signer.title, { size: 8.5, colour: MUTED });
  }

  advance(ctx, 16);
}

/**
 * The GBCA badge on the left; on the right, the freeze stated on the document.
 *
 * Drawn at a FIXED height on every page rather than after the content, so a
 * certificate that ever runs to two pages does not end with a footer floating
 * in the middle of page two.
 */
async function drawFooter(ctx: Ctx, input: CertificatePdfInput): Promise<void> {
  const { branding, certificate } = input;

  const footerY = 56;
  const right = MARGIN + CONTENT_WIDTH;
  const drawBadge = await embedFooterBadge(ctx, branding.showGbcaBadge ? input.gbcaBadge : null);

  /*
   * ⚠️ The freeze, stated on the document itself.
   *
   * The record cannot be re-issued and its figures cannot move. Saying so is
   * what makes the copy in an assessor's pack checkable against ours — and
   * warns anybody holding an altered one that it is not our certificate.
   */
  const notes = [
    'These figures are fixed at issue and cannot be amended.',
    `Quote ${certificate.reference} to verify this certificate.`,
  ];

  for (const [index, page] of ctx.pages.entries()) {
    page.drawLine({
      start: { x: MARGIN, y: footerY + 22 },
      end: { x: right, y: footerY + 22 },
      thickness: 0.5,
      color: HAIRLINE,
    });

    drawBadge?.(page, footerY + 16);

    /*
     * Matt's footer has no page number — a certificate is one page. One that
     * runs on (very long outcome wording) still says so, because a recipient
     * needs to know nothing was lost in a scan or a print.
     */
    const lines =
      ctx.pages.length > 1
        ? [...notes, `Page ${String(index + 1)} of ${String(ctx.pages.length)}`]
        : notes;

    for (const [row, line] of lines.entries()) {
      page.drawText(line, {
        x: right - ctx.regular.widthOfTextAtSize(line, 7.5),
        y: footerY + 8 - row * 10,
        size: 7.5,
        font: ctx.regular,
        color: MUTED,
      });
    }
  }
}

/**
 * `2026-08-31T05:25:00Z` → `3:25 PM`, in SYDNEY time — the time printed
 * beside the collection date. Built from parts, because `en-AU` separates the
 * "pm" with a narrow no-break space the document's font cannot print.
 */
function sydneyTime(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';

  return `${part('hour')}:${part('minute')} ${part('dayPeriod').toUpperCase()}`;
}

/**
 * `1840` → `1,840`, `1240.5` → `1,240.5`.
 *
 * Grouped for readability but never padded to a fixed precision: these are
 * measurements, not money, and `180.00 m²` implies a tape that reported
 * hundredths.
 */
function formatNumber(value: number): string {
  const [whole = '0', fraction] = String(value).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}
