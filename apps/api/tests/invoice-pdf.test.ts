import { describe, expect, it } from 'vitest';
import type { Invoice, InvoiceLayout, InvoiceTemplate } from '@plastago/shared';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { formatMoney, renderInvoicePdf } from '../src/integrations/invoice-pdf.js';
import { A4, MARGIN, type Letterhead } from '../src/integrations/pdf-primitives.js';
import { BRAND } from './helpers/fake-brands.js';
import { textOf } from './helpers/pdf-text.js';

/**
 * The invoice PDF (M7.5, M7.6).
 *
 * ── What is worth asserting about a drawing ───────────────────────────────
 * Not pixels. Comparing rendered bytes to a golden file would fail on a font
 * metric change and tell nobody anything useful.
 *
 * What matters is that the document is STRUCTURALLY sound and that the
 * numbers on it are the numbers it was given: a PDF that paginates wrongly is
 * a page a builder never reads, and a total formatted through a float is a
 * cent the customer disputes. Those are the two classes tested here.
 */

/** One brand's letterhead (2 Nov) — what the renderer prints besides the invoice. */
const BRANDING: Letterhead = {
  name: 'PlastaGo',
  companyName: 'PlastaGo Pty Ltd',
  abn: '51824753556',
  address: '1 Recycling Way, Smithfield NSW 2164',
  phone: '02 9000 0000',
  email: 'accounts@plastago.com.au',
  colour: '#1a4d3a',
  paymentTermsText: 'Payment due within 7 days of the invoice date.',
  footerText: 'PlastaGo — plasterboard recycling',
  bankBsb: '082-343',
  bankAccount: '45 327 0863',
  bankAccountName: 'PlastaGo Pty Ltd',
  showGbcaBadge: true,
};

function template(overrides: Partial<InvoiceTemplate> = {}): InvoiceTemplate {
  return {
    id: '6b00000000000000000000a1',
    name: 'PlastaGo Recycling Invoice (m²)',
    brandId: BRAND.plastago,
    showsWeight: false,
    layout: 'standard',
    accentColour: '#1a4d3a',
    assignedAccountCount: 0,
    deletable: true,
    ...overrides,
  };
}

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'a'.repeat(24),
    invoiceNumber: 104_312,
    kind: 'base',
    status: 'sent',
    brandId: BRAND.plastago,
    accountId: 'b'.repeat(24),
    accountName: 'Clarendon Homes',
    jobId: 'c'.repeat(24),
    jobNumber: 61_402,
    poNumber: 'PO-88214',
    issuedOn: '2026-09-11',
    dueOn: '2026-09-18',
    subtotalExGst: '474.68',
    gst: '47.47',
    totalIncGst: '522.15',
    paidAt: null,
    lines: [
      {
        id: 'd'.repeat(24),
        description: 'Service fee — Sydney',
        quantity: 1,
        unitRate: '220.00',
        amount: '220.00',
        raisedBy: null,
        removable: false,
      },
      {
        id: 'e'.repeat(24),
        description: 'Plasterboard recycling (per m²)',
        quantity: 823.41,
        unitRate: '0.16',
        amount: '131.75',
        raisedBy: null,
        removable: false,
      },
    ],
    templateName: 'PlastaGo Recycling Invoice (m²)',
    pdfKey: null,
    sentAt: null,
    xeroState: 'not-synced',
    xeroLastSyncAt: null,
    xeroMessage: null,
    xeroSentAs: null,
    xeroSentAsReason: null,
    emails: [],
    editable: false,
    changes: [],
    weightBilling: null,
    paymentTermsDays: 7,
    notes: '',
    ...overrides,
  };
}

const PHOTO_LINK = 'https://erp.plastago.com.au/photos/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

function render(
  overrides: {
    invoice?: Partial<Invoice>;
    template?: Partial<InvoiceTemplate>;
    branding?: Partial<Letterhead>;
    photoLink?: string | null;
    gbcaBadge?: Uint8Array | null;
    /** 7 Dec — whether this customer is shown the job's kg. Left out = as the preview. */
    weightShown?: boolean;
  } = {},
) {
  return renderInvoicePdf({
    invoice: invoice(overrides.invoice),
    template: template(overrides.template),
    branding: { ...BRANDING, ...overrides.branding },
    invoiceNumberPrefix: 'PGA-',
    logo: null,
    gbcaBadge: overrides.gbcaBadge ?? null,
    photoLink: overrides.photoLink === undefined ? PHOTO_LINK : overrides.photoLink,
    jobContext: {
      siteName: 'Oran Park Stage 7',
      addressLine: 'Lot 412 Dickson Road',
      suburb: 'Oran Park',
      collectedOn: '2026-09-10',
      recoveredWeightKg: 1840,
      expectedAreaM2: 823.41,
      ...(overrides.weightShown === undefined ? {} : { weightShown: overrides.weightShown }),
    },
  });
}

/**
 * How many pages a rendered document has.
 *
 * ⚠️ Parsed by loading the PDF, NOT by grepping for `/Type /Page`. pdf-lib
 * writes object streams compressed, so the markers are not in the byte stream
 * as text — a regex returns zero for every document and every pagination
 * assertion passes vacuously. Reading it back the way a viewer would is the
 * only honest check.
 */
async function pageCount(pdf: Buffer): Promise<number> {
  const parsed = await PDFDocument.load(pdf);
  return parsed.getPageCount();
}

/** The document title, read back through a real parse. */
async function titleOf(pdf: Buffer): Promise<string | undefined> {
  const parsed = await PDFDocument.load(pdf);
  return parsed.getTitle();
}

describe('formatting money for a document a customer keeps', () => {
  /*
   * ⚠️ These figures arrive as decimal STRINGS because a double cannot hold
   * them exactly. Formatting must not be the place that undoes it.
   */
  it('groups thousands and always shows two decimals', () => {
    expect(formatMoney('1234.5')).toBe('$1,234.50');
    expect(formatMoney('220.00')).toBe('$220.00');
    expect(formatMoney('0.16')).toBe('$0.16');
  });

  it('handles millions, where a naive regex drops a group', () => {
    expect(formatMoney('1234567.89')).toBe('$1,234,567.89');
  });

  it('pads a bare whole number rather than printing "$5."', () => {
    expect(formatMoney('5')).toBe('$5.00');
  });

  it('keeps a credit negative', () => {
    // Credit notes are v1.1, but a negative reaching the formatter must not
    // silently render as a positive charge.
    expect(formatMoney('-90.00')).toBe('-$90.00');
  });

  it('does not round a third decimal into the cents', () => {
    /*
     * `0.165` truncates to `0.16`, it does not round to `0.17`. Rounding here
     * would disagree with the stored amount, and the stored amount is what
     * was charged.
     */
    expect(formatMoney('0.165')).toBe('$0.16');
  });

  it('survives a value with no fractional part at all', () => {
    expect(formatMoney('1000')).toBe('$1,000.00');
  });
});

describe('the rendered document', () => {
  it('produces a valid PDF', async () => {
    const pdf = await render();

    // The magic bytes, and a trailer — enough to know a reader will open it.
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('%%EOF');
    expect(pdf.byteLength).toBeGreaterThan(1000);
  });

  it('fits an ordinary invoice on one page', async () => {
    // Two lines and a totals block should never spill. A second page here
    // means the layout arithmetic has drifted.
    await expect(pageCount(await render())).resolves.toBe(1);
  });

  /*
   * ⚠️ The pagination guard. A fifty-line invoice used to draw straight off
   * the bottom of page one, because the cursor only checked its limit when a
   * helper remembered to ask.
   */
  it('paginates a long invoice instead of drawing off the page', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => ({
      id: String(index).padStart(24, '0'),
      description: `Recycling bags — delivery ${String(index + 1)}`,
      quantity: 2,
      unitRate: '30.00',
      amount: '60.00',
      raisedBy: null,
      removable: false,
    }));

    const pdf = await render({ invoice: { lines } });
    await expect(pageCount(pdf)).resolves.toBeGreaterThan(1);
  });

  it('renders every layout', async () => {
    // A layout that threw would take the whole send path down with it.
    const layouts: InvoiceLayout[] = ['standard', 'detailed', 'compact', 'rcti'];

    for (const layout of layouts) {
      const pdf = await render({ template: { layout } });
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    }
  });

  it('renders with no job context, for an invoice not raised from a job', async () => {
    const pdf = await renderInvoicePdf({
      invoice: invoice({ jobId: null, jobNumber: null }),
      template: template({ layout: 'detailed' }),
      branding: BRANDING,
      invoiceNumberPrefix: 'PGA-',
      logo: null,
      gbcaBadge: null,
      photoLink: null,
      // The detailed layout asks for a site and there is none. It must skip
      // the block, not throw.
      jobContext: null,
    });

    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('renders with branding entirely blank', async () => {
    /*
     * A fresh environment has no logo, no ABN and no bank details. The
     * document must still be produced — degraded, not failed — because the
     * alternative is an invoice that cannot be sent at all.
     */
    const blank: Letterhead = {
      ...BRANDING,
      companyName: '',
      abn: '',
      address: '',
      phone: '',
      email: '',
      paymentTermsText: '',
      footerText: '',
      bankBsb: '',
      bankAccount: '',
      bankAccountName: '',
      showGbcaBadge: false,
    };

    const pdf = await renderInvoicePdf({
      invoice: invoice(),
      template: template(),
      branding: blank,
      invoiceNumberPrefix: '',
      logo: null,
      gbcaBadge: null,
      photoLink: null,
      jobContext: null,
    });

    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('does not fail on a malformed accent colour', async () => {
    // An administrator can type into this field. A bad value falls back to
    // ink rather than throwing halfway through a batch of fifty.
    const pdf = await render({ template: { accentColour: 'not-a-colour' } });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('does not fail on a corrupt logo', async () => {
    /*
     * Bytes that are neither PNG nor JPEG. The embed throws, and the renderer
     * has to fall through to the wordmark — a broken logo must never cost the
     * customer their invoice.
     */
    const pdf = await renderInvoicePdf({
      invoice: invoice(),
      template: template(),
      branding: BRANDING,
      invoiceNumberPrefix: 'PGA-',
      logo: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      gbcaBadge: null,
      photoLink: null,
      jobContext: null,
    });

    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('wraps a long description rather than running off the edge', async () => {
    const pdf = await render({
      invoice: {
        lines: [
          {
            id: 'f'.repeat(24),
            description:
              'Contamination charge — mixed construction waste including timber offcuts, plastic sheeting and metal strapping found through the load on arrival at the tip',
            quantity: 1,
            unitRate: '90.00',
            amount: '90.00',
            raisedBy: 'Danny Pereira',
            removable: false,
          },
        ],
      },
    });

    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    await expect(pageCount(pdf)).resolves.toBe(1);
  });

  it('sets a document title carrying the prefixed number', async () => {
    // What a browser shows in the tab and what the file manager indexes.
    const pdf = await render();
    await expect(titleOf(pdf)).resolves.toContain('PGA-104312');
  });
});

/** Every link a reader can click — where it points and where it sits — read back through a real parse. */
async function linksOf(pdf: Buffer): Promise<{ uri: string; rect: number[] }[]> {
  const parsed = await PDFDocument.load(pdf);
  return parsed.getPages().flatMap((page) =>
    (page.node.Annots()?.asArray() ?? []).map((ref) => {
      const annotation = parsed.context.lookup(ref, PDFDict);
      const action = annotation.lookup(PDFName.of('A'), PDFDict);
      return {
        uri: action.lookup(PDFName.of('URI'), PDFString).decodeText(),
        rect: annotation
          .lookup(PDFName.of('Rect'), PDFArray)
          .asArray()
          .map((value) => (value as PDFNumber).asNumber()),
      };
    }),
  );
}

/** Inside the printable area, left to right. */
function insideMargins(rect: number[]): boolean {
  const [left = -1, , right = Infinity] = rect;
  return left >= MARGIN && right <= A4.width - MARGIN;
}

/** A 1×1 PNG — enough to be embedded as an image. */
const BADGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('Matt’s layout (2 Nov)', () => {
  it('puts the company, ABN, phone and email under the letterhead, and has no FROM box', async () => {
    const text = textOf(await render());

    expect(text).toContain('PlastaGo Pty Ltd | ABN: 51 824 753 556');
    expect(text).toContain('02 9000 0000 | accounts@plastago.com.au');
    expect(text).toContain('TAX INVOICE');
    expect(text).toContain('PGA-104312');
    expect(text).toContain('BILL TO');
    expect(text).not.toContain('FROM');
  });

  // Found in the final QA (3 Nov): "within 7 days" printed under a 30-day due date.
  it('fills {days} in the payment wording with THIS customer’s terms', async () => {
    const text = textOf(
      await render({
        invoice: { paymentTermsDays: 30, dueOn: '2026-10-10' },
        branding: { paymentTermsText: 'Payment due within {days} days of the invoice date.' },
      }),
    );

    expect(text).toContain('Payment due within 30 days of the invoice date.');
    expect(text).not.toContain('{days}');
  });

  it('prints wording without {days} exactly as the brand wrote it', async () => {
    expect(textOf(await render())).toContain('Payment due within 7 days of the invoice date.');
  });

  /*
   * 7 Dec — every bagged job is weighed now. A "weight shown" template prints
   * the kg only for a customer who is shown it; one shown square metres only
   * gets the m² alone, on the same template.
   */
  it('prints the kg on a weight template only for a customer shown it', async () => {
    const detailedWithWeight = { layout: 'detailed' as const, showsWeight: true };

    const shown = textOf(await render({ template: detailedWithWeight, weightShown: true }));
    const hidden = textOf(await render({ template: detailedWithWeight, weightShown: false }));
    const noWeightTemplate = textOf(
      await render({ template: { layout: 'detailed' }, weightShown: true }),
    );

    expect(shown).toContain('1840 kg recovered');
    expect(hidden).not.toContain('kg recovered');
    expect(hidden).toContain('823.41 m²');
    expect(noWeightTemplate).not.toContain('kg recovered');
  });

  it('prints where the job’s photos are, and nothing when the invoice has no job', async () => {
    expect(textOf(await render())).toContain(`Photos for this job are available at: ${PHOTO_LINK}`);
    expect(textOf(await render({ photoLink: null }))).not.toContain('Photos for this job');
  });

  it('makes the printed address a clickable link to the photo page', async () => {
    const links = await linksOf(await render());

    expect(links).toHaveLength(1);
    expect(links[0]?.uri).toBe(PHOTO_LINK);
    expect(await linksOf(await render({ photoLink: null }))).toEqual([]);
  });

  it('keeps a real production link on one line, inside the margins', async () => {
    // A real token from QA: 3pt wider than the page at the full 8.5pt size.
    const real = 'https://erp.plastago.com.au/photos/ehXE2gH3fkIQQIGID9kCOHbt7ykE2QNlNX3XQXezYIE';
    const pdf = await render({ photoLink: real });

    expect(textOf(pdf)).toContain(`Photos for this job are available at: ${real}`);
    const [only] = await linksOf(pdf);
    expect(only?.uri).toBe(real);
    expect(insideMargins(only?.rect ?? [])).toBe(true);
  });

  it('puts a link too long for one line on its own line rather than over the margin', async () => {
    const wide = `https://erp.plastago.com.au/photos/${'W'.repeat(43)}`;
    const pdf = await render({ photoLink: wide });
    const lines = textOf(pdf).split('\n');

    expect(lines).toContain('Photos for this job are available at:');
    expect(lines).toContain(wide);
    const [only] = await linksOf(pdf);
    expect(only?.uri).toBe(wide);
    expect(insideMargins(only?.rect ?? [])).toBe(true);
  });

  it('prints the brand’s payment wording instead of its own "please quote" line', async () => {
    const text = textOf(await render());

    expect(text).toContain('Payment due within 7 days of the invoice date.');
    expect(text).toContain('PlastaGo Pty Ltd   ·   BSB 082-343   ·   Acct 45 327 0863');
    expect(text).not.toContain('as the payment reference');
  });

  it('draws the GBCA badge image only while the brand has it switched on', async () => {
    const isImage = (pdf: Buffer) => pdf.toString('latin1').includes('/Subtype /Image');

    expect(isImage(await render({ gbcaBadge: BADGE }))).toBe(true);
    expect(isImage(await render({ gbcaBadge: BADGE, branding: { showGbcaBadge: false } }))).toBe(
      false,
    );
    // The old text line is gone either way: the badge is the image Matt uploads.
    expect(textOf(await render({ gbcaBadge: BADGE }))).not.toContain(
      'Green Building Council of Australia member',
    );
  });

  it('centres the footer text and keeps the page number', async () => {
    const text = textOf(await render());
    // The em dash is WinAnsi-encoded in the PDF, so the plain words are what is checked.
    expect(text).toContain('plasterboard recycling');
    expect(text).toContain('Page 1 of 1');
  });

  it('keeps the RCTI declaration on an RCTI', async () => {
    const text = textOf(await render({ template: { layout: 'rcti' } }));
    expect(text).toContain('RECIPIENT CREATED TAX INVOICE');
    expect(text).toContain('declare that this is a recipient created tax invoice');
  });
});
