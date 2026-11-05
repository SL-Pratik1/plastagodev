import { PDFString, rgb, type PDFDocument, type PDFFont, type PDFPage } from 'pdf-lib';

/**
 * The drawing primitives both generated documents share.
 *
 * ── Why this is its own module ────────────────────────────────────────────
 * The invoice (M7.5) and the diversion certificate (M9.5) are drawn with
 * `pdf-lib` rather than rendered from HTML — see the note at the top of
 * `invoice-pdf.ts` for that decision. The consequence is that layout is
 * arithmetic, and arithmetic duplicated across two documents drifts: a page
 * break that works on an invoice and not on a certificate is a bug nobody sees
 * until a customer's copy has a line missing off the bottom.
 *
 * So the cursor, the page-break rule, the wrapper and the measurements live
 * HERE, once, and each document is a sequence of draws on top of them.
 *
 * ⚠️ Nothing in this file performs I/O or knows what a job, an invoice or a
 * certificate is. It measures text and moves down a page.
 */

/* ── Page geometry, in PostScript points (72 per inch) ────────────────────── */

export const A4 = { width: 595.28, height: 841.89 } as const;
export const MARGIN = 48;
export const CONTENT_WIDTH = A4.width - MARGIN * 2;

/** Leaves room for the footer strip and the page number below it. */
export const BOTTOM_LIMIT = 96;

export const INK = rgb(0.11, 0.12, 0.13);
export const MUTED = rgb(0.42, 0.45, 0.48);
export const HAIRLINE = rgb(0.85, 0.86, 0.87);
export const PAPER_TINT = rgb(0.97, 0.97, 0.98);

export type Colour = ReturnType<typeof rgb>;

/**
 * The company a document is issued as — one brand's letterhead (2 Nov).
 *
 * Declared here rather than imported from the brands domain so the drawing
 * modules stay free of domain imports; the brand record satisfies it as is.
 * Every field degrades to "leave it off the page" when empty: a document that
 * says "Company Name Here" has gone to a customer, and that is worse than a gap.
 */
export interface Letterhead {
  name: string;
  /** The legal entity — "Plasta-Go Pty Ltd". */
  companyName: string;
  abn: string;
  address: string;
  phone: string;
  email: string;
  /** `#rrggbb`. */
  colour: string;
  paymentTermsText: string;
  footerText: string;
  bankAccountName: string;
  bankBsb: string;
  bankAccount: string;
  showGbcaBadge: boolean;
}

/** A cursor over one growing document. */
export interface Ctx {
  doc: PDFDocument;
  page: PDFPage;
  /** Distance from the BOTTOM of the page to the next thing drawn. */
  y: number;
  regular: PDFFont;
  bold: PDFFont;
  accent: Colour;
  pages: PDFPage[];
}

/**
 * Move down, starting a new page when the content would run into the footer.
 *
 * Returns nothing and mutates the cursor, because every draw helper needs the
 * same "am I still on this page?" question answered the same way — and a helper
 * that forgot to ask would silently draw off the bottom edge.
 */
export function advance(ctx: Ctx, by: number): void {
  ctx.y -= by;
  if (ctx.y > BOTTOM_LIMIT) return;

  ctx.page = ctx.doc.addPage([A4.width, A4.height]);
  ctx.pages.push(ctx.page);
  ctx.y = A4.height - MARGIN;
}

export function text(
  ctx: Ctx,
  value: string,
  options: {
    x?: number;
    size?: number;
    font?: PDFFont;
    colour?: Colour;
    /** Right edge to align against, for money and figure columns. */
    rightAt?: number;
  } = {},
): void {
  const font = options.font ?? ctx.regular;
  const size = options.size ?? 9.5;
  const x =
    options.rightAt === undefined
      ? (options.x ?? MARGIN)
      : options.rightAt - font.widthOfTextAtSize(value, size);

  ctx.page.drawText(value, {
    x,
    y: ctx.y,
    size,
    font,
    color: options.colour ?? INK,
  });
}

/**
 * Wrap to a width, measuring the real font rather than guessing at characters.
 *
 * A site address or a terms paragraph is arbitrary text an administrator typed;
 * counting characters overflows on capitals and wastes half a line on
 * lowercase. Returns the lines so callers can decide how many to keep.
 */
export function wrap(value: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];

  for (const paragraphText of value.split('\n')) {
    let current = '';

    for (const word of paragraphText.split(/\s+/).filter(Boolean)) {
      const candidate = current === '' ? word : `${current} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= width) {
        current = candidate;
        continue;
      }
      if (current !== '') lines.push(current);
      current = word;
    }

    lines.push(current);
  }

  return lines;
}

export function paragraph(
  ctx: Ctx,
  value: string,
  options: { size?: number; colour?: Colour; leading?: number; font?: PDFFont } = {},
): void {
  if (value.trim() === '') return;

  const size = options.size ?? 9;
  const leading = options.leading ?? size + 3;
  const font = options.font ?? ctx.regular;

  for (const line of wrap(value, font, size, CONTENT_WIDTH)) {
    text(ctx, line, { size, colour: options.colour ?? MUTED, font });
    advance(ctx, leading);
  }
}

/** One word in one weight, and whether a space came before it. */
interface Run {
  text: string;
  bold: boolean;
  spaceBefore: boolean;
}

/**
 * The words of one paragraph, each with its weight, where `**…**` is bold.
 *
 * An unpaired `**` prints as typed rather than turning the rest of the
 * paragraph bold — it is far more likely a typo than an instruction.
 */
function runsOf(value: string): Run[] {
  const parts = value.split('**');
  if (parts.length % 2 === 0) {
    const unpaired = parts.pop() ?? '';
    parts[parts.length - 1] = `${parts.at(-1) ?? ''}**${unpaired}`;
  }

  const runs: Run[] = [];
  let spaceBefore = false;
  for (const [index, part] of parts.entries()) {
    for (const token of part.split(/(\s+)/)) {
      if (token === '') continue;
      if (/^\s+$/.test(token)) {
        spaceBefore = true;
        continue;
      }
      runs.push({ text: token, bold: index % 2 === 1, spaceBefore });
      spaceBefore = false;
    }
  }
  return runs;
}

/**
 * A paragraph in which `**…**` is bold, wrapped to `width` from `x`.
 *
 * For text an administrator types — the certificate's recycling-outcome
 * wording (2 Nov), which Matt drew with "**100% recycled**" in bold. Moves the
 * cursor exactly as `paragraph` does.
 */
export function richParagraph(
  ctx: Ctx,
  value: string,
  options: { x?: number; width?: number; size?: number; leading?: number; colour?: Colour } = {},
): void {
  const size = options.size ?? 10;
  const leading = options.leading ?? size + 4;
  const x = options.x ?? MARGIN;
  const width = options.width ?? MARGIN + CONTENT_WIDTH - x;
  const fontOf = (run: Run) => (run.bold ? ctx.bold : ctx.regular);

  let line: Run[] = [];
  let lineWidth = 0;
  const gapBefore = (run: Run) =>
    line.length > 0 && run.spaceBefore ? fontOf(run).widthOfTextAtSize(' ', size) : 0;

  /*
   * Each stretch of one weight is drawn as ONE string, spaces included — not a
   * word at a time. Drawn word by word the page looks the same, but the spaces
   * are only gaps, and copying the wording out of the PDF (into a Green Star
   * report, say) runs the words together.
   */
  const flush = () => {
    let cursor = x;
    let segment = '';
    let segmentFont: PDFFont | null = null;
    const draw = () => {
      if (segment === '' || segmentFont === null) return;
      ctx.page.drawText(segment, {
        x: cursor,
        y: ctx.y,
        size,
        font: segmentFont,
        color: options.colour ?? INK,
      });
      cursor += segmentFont.widthOfTextAtSize(segment, size);
    };

    for (const [index, run] of line.entries()) {
      const space = index > 0 && run.spaceBefore ? ' ' : '';
      if (fontOf(run) === segmentFont) {
        segment += space + run.text;
        continue;
      }
      // The space between two weights belongs to the stretch before it.
      segment += space;
      draw();
      segment = run.text;
      segmentFont = fontOf(run);
    }
    draw();

    advance(ctx, leading);
    line = [];
    lineWidth = 0;
  };

  for (const run of runsOf(value)) {
    const runWidth = fontOf(run).widthOfTextAtSize(run.text, size);
    if (line.length > 0 && lineWidth + gapBefore(run) + runWidth > width) flush();
    lineWidth += gapBefore(run) + runWidth;
    line.push(run);
  }
  if (line.length > 0) flush();
}

export function rule(ctx: Ctx, colour: Colour = HAIRLINE, thickness = 0.75): void {
  ctx.page.drawLine({
    start: { x: MARGIN, y: ctx.y },
    end: { x: MARGIN + CONTENT_WIDTH, y: ctx.y },
    thickness,
    color: colour,
  });
}

/**
 * Make text just drawn on the cursor's line clickable.
 *
 * pdf-lib draws text, not links. Without this, a printed address is only
 * clickable in the viewers that guess at URLs in plain text — Chrome and
 * Acrobat do, many phone and mail-preview viewers do not.
 */
export function link(
  ctx: Ctx,
  url: string,
  area: { x: number; width: number; size: number },
): void {
  const annotation = ctx.doc.context.register(
    ctx.doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      // From just under the baseline (descenders) to the top of the capitals.
      Rect: [area.x, ctx.y - area.size * 0.25, area.x + area.width, ctx.y + area.size],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
    }),
  );
  ctx.page.node.addAnnot(annotation);
}

/** `2026-09-11` → `11 Sep 2026`. Unambiguous for an Australian reader. */
export function formatDate(iso: string | null): string {
  if (!iso) return '—';

  const [year, month, day] = iso.split('-');
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  const index = Number(month) - 1;
  if (!year || !day || index < 0 || index > 11) return iso;

  return `${day} ${months[index] ?? month} ${year}`;
}

/** `#1a4d3a` → a pdf-lib colour, falling back to ink on anything malformed. */
export function parseHex(hex: string): Colour {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) return INK;

  const int = Number.parseInt(match[1], 16);
  return rgb(((int >> 16) & 255) / 255, ((int >> 8) & 255) / 255, (int & 255) / 255);
}

/**
 * Embed a PNG or JPEG, told apart by magic bytes.
 *
 * ⚠️ Returns null rather than throwing on anything it cannot read. A corrupt
 * logo must not cost a customer their invoice or their certificate — the caller
 * falls back to type and records why.
 */
export async function embedImage(
  doc: PDFDocument,
  bytes: Uint8Array,
): Promise<Awaited<ReturnType<PDFDocument['embedPng']>> | null> {
  try {
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
    return isPng ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    return null;
  }
}

/**
 * The GBCA member badge, bottom-left on every page of both documents — this
 * year's IMAGE, uploaded on the brand (Matt, 2 Nov).
 *
 * Embedded ONCE and returned as a function that draws it on a page with its
 * top at `top`. Null when there is nothing to draw — switched off, none
 * uploaded, or bytes that cannot be read — so the caller leaves no gap.
 */
export async function embedFooterBadge(
  ctx: Ctx,
  bytes: Uint8Array | null,
): Promise<((page: PDFPage, top: number) => void) | null> {
  const image = bytes ? await embedImage(ctx.doc, bytes) : null;
  if (!image) return null;

  // Bounded by height AND width, so a wide badge and a square one both fit the corner.
  const width = Math.min(120, image.width * (28 / image.height));
  const height = image.height * (width / image.width);

  return (page, top) => {
    page.drawImage(image, { x: MARGIN, y: top - height, width, height });
  };
}

/** `51824753556` → `51 824 753 556`, the way an ABN is printed. Anything else as typed. */
export function formatAbn(abn: string): string {
  const digits = abn.replace(/\s/g, '');
  return /^\d{11}$/.test(digits)
    ? `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`
    : abn;
}

export interface LetterheadHeader {
  /** The document type, one line each — "TAX INVOICE", or the certificate's two. */
  titleLines: readonly string[];
  /** "PGE-104312", "PG-CERT-2026-0002". */
  reference: string;
  /** An optional small line under the reference — "Issued 20 Oct 2026". */
  subline?: string;
  letterhead: Letterhead;
  /** PNG or JPEG bytes, or null to set the company name in type instead. */
  logo: Uint8Array | null;
}

/**
 * The header both documents share (Matt, 2 Nov): the document type and its
 * reference on the LEFT; the brand's logo on the RIGHT, with the company and
 * ABN, then the phone and email, in two small lines beneath it; then a heavy
 * rule in the accent colour.
 *
 * ── Why the company details sit under the logo ─────────────────────────────
 * Matt's mark-ups dropped the separate "FROM" / "ISSUED BY" box: the
 * letterhead says who issued the document, as it does on paper. One place for
 * it means the invoice and the certificate cannot disagree about the company.
 *
 * Never a placeholder frame: no logo, or one that cannot be read, sets the
 * company name in type — an empty box where a logo belongs looks broken.
 */
export async function drawLetterheadHeader(ctx: Ctx, input: LetterheadHeader): Promise<void> {
  const top = ctx.y;
  const right = MARGIN + CONTENT_WIDTH;
  const { letterhead } = input;

  /* ── Right: the mark, then the company lines under it ─────────────────── */
  const image = input.logo ? await embedImage(ctx.doc, input.logo) : null;
  let markBottom: number;
  let markWidth: number;

  if (image) {
    // Bounded by height AND width, so a wide mark and a square one both sit right.
    let height = 40;
    let width = image.width * (height / image.height);
    if (width > 230) {
      width = 230;
      height = image.height * (width / image.width);
    }
    ctx.page.drawImage(image, { x: right - width, y: top - height + 10, width, height });
    markBottom = top - height + 10;
    markWidth = width;
  } else {
    const wordmark = letterhead.companyName || letterhead.name;
    ctx.y = top - 8;
    text(ctx, wordmark, { size: 16, font: ctx.bold, rightAt: right });
    markBottom = ctx.y - 4;
    markWidth = ctx.bold.widthOfTextAtSize(wordmark, 16);
  }

  const contact = [
    [letterhead.companyName, letterhead.abn === '' ? '' : `ABN: ${formatAbn(letterhead.abn)}`],
    [letterhead.phone, letterhead.email],
  ]
    .map((parts) => parts.filter((part) => part.trim() !== '').join(' | '))
    .filter((line) => line !== '');

  ctx.y = markBottom - 9;
  for (const line of contact) {
    text(ctx, line, { size: 7.5, font: ctx.bold, rightAt: right });
    advance(ctx, 9.5);
  }
  const rightBottom = ctx.y;

  /* ── Left: the document type and its reference ────────────────────────── */
  // Never under the mark: a long title steps its size down rather than overlap.
  const room = CONTENT_WIDTH - Math.max(markWidth, 200) - 16;
  ctx.y = top - 4;
  for (const line of input.titleLines) {
    const size = Math.min(15, (15 * room) / ctx.bold.widthOfTextAtSize(line, 15));
    text(ctx, line, { size, font: ctx.bold, colour: ctx.accent });
    advance(ctx, size + 3);
  }
  text(ctx, input.reference, { size: 11, font: ctx.bold });
  if (input.subline) {
    advance(ctx, 13);
    text(ctx, input.subline, { size: 8.5, colour: MUTED });
  }
  const leftBottom = ctx.y;

  ctx.y = Math.min(leftBottom, rightBottom) - 10;
  rule(ctx, ctx.accent, 2.5);
  advance(ctx, 20);
}
