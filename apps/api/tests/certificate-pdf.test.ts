import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { standardCertificateOutcome, type Certificate } from '@plastago/shared';
import { renderCertificatePdf } from '../src/integrations/certificate-pdf.js';
import type { Letterhead } from '../src/integrations/pdf-primitives.js';
import { drawnText, textOf } from './helpers/pdf-text.js';

/**
 * The Waste Diversion and Recycling Certificate, drawn to Matt's 2 Nov mock-up.
 *
 * Rendered for real and read back out — the layout is arithmetic, and the only
 * honest check of arithmetic is the document it produced.
 */

const BRANDING: Letterhead = {
  name: 'PlastaGo',
  companyName: 'Plasta-Go Pty Ltd',
  abn: '22669797915',
  address: '',
  phone: '1300 395 438',
  email: 'accounts@plastago.com.au',
  colour: '#1a4d3a',
  paymentTermsText: '',
  footerText: '',
  bankAccountName: '',
  bankBsb: '',
  bankAccount: '',
  showGbcaBadge: true,
};

/** The certificate in Matt's mock-up. */
function certificate(overrides: Partial<Certificate> = {}): Certificate {
  return {
    id: '6ae8723d6d76ba90a4e67e01',
    reference: 'PG-CERT-2026-0002',
    scope: 'job',
    state: 'issued',
    accountId: '6ae8723d6d76ba90a4e67e02',
    accountName: 'PDemo Plastering Co Pty Ltd',
    accountAddress: 'Level 2, 40 Darcy Road, Westmead 2145',
    brandId: '6ae8723d6d76ba90a4e67e03',
    siteName: 'Sample Estate',
    siteAddress: 'Lot 42, 42 Example Road, Sydney',
    jobNumber: 61_338,
    poNumber: '79901234/56',
    collectedOn: '2026-09-01',
    // 05:25 UTC is 3:25 PM in Sydney in September (AEST, +10).
    collectedAt: '2026-09-01T05:25:00.000Z',
    periodFrom: '2026-09-01',
    periodTo: '2026-09-01',
    jobs: 1,
    areaM2: 180,
    kgDiverted: 1840,
    certificateType: 'm2-and-kg',
    weightBasis: 'weighed',
    weighingMethod: 'crane-scale',
    docketNumber: 'WB-20481',
    tippedOffAt: '2026-10-20T03:00:00.000Z',
    // 22:30 UTC on the 19th is 9:30 AM on 20 Oct in Sydney — the date printed.
    issuedAt: '2026-10-19T22:30:00.000Z',
    issuedTo: 'sustainability@pdemo.com.au',
    issuedByName: 'Priya Raman',
    hasPdf: false,
    ...overrides,
  };
}

/** A 1×1 PNG — enough to be embedded as an image. */
const BADGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function render(
  overrides: {
    certificate?: Partial<Certificate>;
    branding?: Partial<Letterhead>;
    gbcaBadge?: Uint8Array | null;
    outcomeText?: string;
  } = {},
): Promise<Buffer> {
  return renderCertificatePdf({
    certificate: certificate(overrides.certificate),
    branding: { ...BRANDING, ...overrides.branding },
    logo: null,
    gbcaBadge: overrides.gbcaBadge === undefined ? null : overrides.gbcaBadge,
    outcomeText: overrides.outcomeText ?? standardCertificateOutcome('PlastaGo'),
    signer: { name: 'PDemo Sarah Mitchell', title: 'Environmental Compliance Manager' },
    signature: null,
  });
}

/** Every word in drawing order on one line — wrapped and mixed-weight wording reads straight through. */
function wordsOf(pdf: Buffer): string {
  return textOf(pdf).replace(/\s+/g, ' ');
}

/** The page content operators, inflated — for the colours they set. */
function contentOf(pdf: Buffer): string {
  return [...pdf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((match) => {
      try {
        return inflateSync(Buffer.from(match[1] ?? '', 'latin1')).toString('latin1');
      } catch {
        return '';
      }
    })
    .join('\n');
}

const hasImage = (pdf: Buffer) => pdf.toString('latin1').includes('/Subtype /Image');

describe('the header (Matt, 2 Nov)', () => {
  it('is titled and referenced as Matt drew it, issued on the Sydney date', async () => {
    const pdf = await render();
    const text = textOf(pdf);

    expect(text).toContain('WASTE DIVERSION AND');
    expect(text).toContain('RECYCLING CERTIFICATE');
    expect(text).toContain('PG-CERT-2026-0002');
    expect(text).toContain('Issued 20 Oct 2026');
    expect(text).not.toContain('CERTIFICATE OF RECYCLING');
    expect((await PDFDocument.load(pdf)).getTitle()).toBe(
      'Waste Diversion and Recycling Certificate PG-CERT-2026-0002',
    );
  });

  it('puts the company and ABN under the letterhead, and has no ISSUED BY box', async () => {
    const text = textOf(await render());

    expect(text).toContain('Plasta-Go Pty Ltd | ABN: 22 669 797 915');
    expect(text).toContain('1300 395 438 | accounts@plastago.com.au');
    expect(text).not.toContain('ISSUED BY');
  });

  it('draws the heading and the weight in the brand’s own colour', async () => {
    // #c0392b → 0.7529 0.2235 0.1686.
    const content = contentOf(await render({ branding: { colour: '#c0392b' } }));
    expect(content).toMatch(/0\.7529\d* 0\.2235\d* 0\.1686\d* rg/);
  });
});

describe('who it is for, and the collection', () => {
  it('prints ISSUED TO with the customer’s own address', async () => {
    const text = textOf(await render());

    expect(text).toContain('ISSUED TO');
    expect(text).toContain('PDemo Plastering Co Pty Ltd');
    expect(text).toContain('Level 2, 40 Darcy Road, Westmead 2145');
  });

  it('prints COLLECTION with the site, the Sydney time, the pickup and the PO', async () => {
    const text = textOf(await render());

    expect(text).toContain('COLLECTION');
    expect(text).toContain('Sample Estate, Lot 42, 42 Example Road, Sydney');
    expect(text).toContain('Collected 01 Sep 2026');
    expect(text).toContain('3:25 PM');
    expect(text).toContain('Pickup #61338');
    expect(text).toContain('PO: 79901234/56');
  });

  // Found in the final QA (3 Nov): the site's name already holds its street.
  it('says the street once when the site name already holds it', async () => {
    const text = textOf(
      await render({
        certificate: {
          siteName: 'Lot 17, 7 Gledswood Road',
          siteAddress: '7 Gledswood Road, Catherine Field',
        },
      }),
    );

    expect(text).toContain('Lot 17, 7 Gledswood Road, Catherine Field');
    expect(text).not.toContain('7 Gledswood Road, 7 Gledswood Road');
  });

  it('leaves out what a job does not have, rather than printing a dash', async () => {
    const text = textOf(
      await render({ certificate: { accountAddress: null, poNumber: null, collectedAt: null } }),
    );

    expect(text).not.toContain('PO:');
    expect(text).toContain('Collected 01 Sep 2026');
    expect(text).not.toContain('PM');
  });

  it('prints a multi-job certificate’s pickups and dates instead of one collection', async () => {
    const text = textOf(
      await render({
        certificate: {
          scope: 'account',
          siteName: null,
          siteAddress: null,
          jobNumber: null,
          poNumber: null,
          collectedOn: null,
          collectedAt: null,
          periodFrom: '2026-08-01',
          periodTo: '2026-08-31',
          jobs: 12,
        },
      }),
    );

    expect(text).toContain('12 pickups');
    expect(text).toContain('TOTAL JOB SIZE');
    expect(text).not.toContain('Collected');
    expect(text).not.toContain('Pickup #');
  });
});

describe('the figures', () => {
  it('prints the weight in kilograms — never tonnes', async () => {
    const text = textOf(await render());

    expect(text).toContain('JOB SIZE');
    expect(text).toContain('180 m²');
    expect(text).toContain('DIVERTED FROM LANDFILL');
    expect(text).toContain('1,840 kg');
    expect(text).not.toMatch(/tonne/i);
  });

  /* Matt, 16 Nov: the kg-only certificate. */
  it('prints the kilograms alone on a kg-only certificate — no m², not even "Not supplied"', async () => {
    const text = textOf(
      await render({ certificate: { certificateType: 'kg-only', areaM2: null } }),
    );
    expect(text).toContain('DIVERTED FROM LANDFILL');
    expect(text).toContain('1,840 kg');
    expect(text).not.toContain('JOB SIZE');
    expect(text).not.toContain('Not supplied');
    expect(text).not.toContain('m²');
  });

  it('prints "Not supplied" rather than 0 m² when the job has no area', async () => {
    const text = textOf(await render({ certificate: { areaM2: null } }));
    expect(text).toContain('Not supplied');
    expect(text).not.toContain('0 m²');
  });
});

describe('Material & recycling outcome', () => {
  it('prints the standard wording in the brand’s name, with its bullets', async () => {
    const pdf = await render();
    const words = wordsOf(pdf);

    expect(words).toContain('Material & recycling outcome');
    expect(words).toContain('Material Type: Plasterboard');
    expect(words).toContain('has been 100% recycled by PlastaGo.');
    expect(words).toContain('NSW EPA Plasterboard Resource Recovery Order 2014.');
    // Two bullets — "•" is 0x95 in the font's encoding.
    expect(drawnText(pdf).filter((piece) => piece.text === '\x95')).toHaveLength(2);
  });

  it('sets **marked** words in bold and the rest in the regular face', async () => {
    const drawn = drawnText(await render());
    const fontOf = (word: string) =>
      drawn.find((piece) => piece.text.trim().split(' ').includes(word))?.font;

    expect(fontOf('100%')).toBe('Helvetica-Bold');
    expect(fontOf('recycled')).toBe('Helvetica-Bold');
    expect(fontOf('Plasterboard')).toBe('Helvetica');
  });

  it('keeps real spaces in the wording, so it copies out of the PDF as typed', async () => {
    const lines = textOf(await render()).split('\n');

    // One string per stretch of one weight — not a word at a time.
    expect(lines).toContain('Material Type: Plasterboard');
    expect(lines.some((line) => line.includes('NSW EPA Plasterboard Resource'))).toBe(true);
  });

  it('prints the brand’s own wording, and an unpaired ** exactly as typed', async () => {
    const words = wordsOf(
      await render({ outcomeText: 'Every load is recycled at our **own plant.\n\nThank you.' }),
    );

    expect(words).toContain('Every load is recycled at our **own plant.');
    expect(words).toContain('Thank you.');
    expect(words).not.toContain('Material Type');
  });
});

/* Matt, 16 Nov: "2 different types of weighing methods — Crane Scale, Weighbridge". */
describe('the weighing method', () => {
  it('says crane scale, or weighbridge when the truck carried the load alone', async () => {
    const crane = textOf(await render());
    const weighbridge = textOf(await render({ certificate: { weighingMethod: 'weighbridge' } }));

    expect(crane).toContain('calibrated crane scale');
    expect(weighbridge).toContain('weighbridge, with the truck carrying this load only');
    expect(weighbridge).not.toContain('crane scale');
  });
});

describe('the measurement, the signer and the footer', () => {
  it('keeps the measurement rows, without their old heading', async () => {
    const text = textOf(await render());

    expect(text).toContain('Method');
    expect(text).toContain('Weighbridge docket');
    expect(text).toContain('WB-20481');
    expect(text).toContain('Tipped');
    expect(text).not.toContain('HOW THIS WAS MEASURED');
  });

  it('prints the signer named in Settings', async () => {
    const text = textOf(await render());
    expect(text).toContain('PDemo Sarah Mitchell');
    expect(text).toContain('Environmental Compliance Manager');
  });

  it('states the freeze in the footer, with no page number on a one-page certificate', async () => {
    const pdf = await render();
    const text = textOf(pdf);

    expect(text).toContain('These figures are fixed at issue and cannot be amended.');
    expect(text).toContain('Quote PG-CERT-2026-0002 to verify this certificate.');
    expect(text).not.toContain('Page 1 of 1');
    expect(text).not.toContain('against reconciled weighbridge records');
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
  });

  it('draws the GBCA badge image only while the brand has it switched on', async () => {
    expect(hasImage(await render({ gbcaBadge: BADGE }))).toBe(true);
    expect(hasImage(await render({ gbcaBadge: BADGE, branding: { showGbcaBadge: false } }))).toBe(
      false,
    );
    expect(textOf(await render({ gbcaBadge: BADGE }))).not.toContain(
      'Green Building Council of Australia member',
    );
  });

  it('numbers its pages when very long wording runs it on to a second', async () => {
    const outcomeText = Array.from(
      { length: 40 },
      (_, index) => `- Line ${String(index + 1)} of a very long recycling statement.`,
    ).join('\n');
    const pdf = await render({ outcomeText });

    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(2);
    expect(textOf(pdf)).toContain('Page 1 of 2');
    expect(textOf(pdf)).toContain('Page 2 of 2');
  });
});
