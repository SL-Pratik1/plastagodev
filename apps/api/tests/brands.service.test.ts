import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrandWriteSchema, type BrandWrite, type Role } from '@plastago/shared';
import { BRAND, createFakeBrandRepository } from './helpers/fake-brands.js';

/**
 * Brands (Matt, 2 Nov) — the letterhead, bank, prefix and terms each brand's
 * documents print.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • **A document that is not a valid tax invoice.** No ABN — or one with no
 *    company to belong to — means the customer may lawfully withhold payment.
 *  • **A payment that goes nowhere.** A BSB with no account number, or no
 *    account name, is money the business never sees.
 *  • **Two brands that print the same.** A shared name or prefix makes the
 *    letterhead say nothing about whose invoice it is.
 *  • **A retired brand still taking work**, or the last one being retired.
 *  • **A logo pointed at the wrong file** — another brand's, or a PDF.
 */

let brands: ReturnType<typeof createFakeBrandRepository>;

vi.mock('../src/domains/brands/brand.repository.js', () => ({
  get brandRepository() {
    return brands.repository;
  },
}));

/** Keys the fake bucket holds. A confirm reads one back before accepting it. */
let storedObjects = new Set<string>();
let removedObjects: string[] = [];
let keyCount = 0;

vi.mock('../src/integrations/storage.js', () => ({
  buildKey: (input: { scope: string; ownerId: string; kind: string }) =>
    `plastago/${input.scope}/${input.ownerId}/${input.kind}/${String(++keyCount)}.png`,
  getStorage: () => ({
    presignUpload: ({ key }: { key: string }) =>
      Promise.resolve({
        key,
        uploadUrl: `http://storage.test/${key}`,
        headers: {},
        expiresAt: '2026-11-02T00:00:00.000Z',
      }),
    presignDownload: (key: string) => Promise.resolve(`http://storage.test/${key}?signed`),
    get: (key: string) =>
      storedObjects.has(key) ? Promise.resolve(null) : Promise.reject(new Error('no such object')),
    remove: (key: string) => {
      removedObjects.push(key);
      storedObjects.delete(key);
      return Promise.resolve();
    },
  }),
}));

const { brandService } = await import('../src/domains/brands/brand.service.js');

const SUPER = { roles: ['super-admin'] as Role[], userId: 'usr0000000000000000000s1' };
const OPERATIONS = { roles: ['operations'] as Role[] };
const OFFICE = { roles: ['office-staff'] as Role[] };
const CUSTOMER = { roles: ['customer-administrator'] as Role[] };

beforeEach(() => {
  brands = createFakeBrandRepository();
  storedObjects = new Set();
  removedObjects = [];
  keyCount = 0;
});

/** A complete, valid brand form. */
function draft(overrides: Partial<BrandWrite> = {}): BrandWrite {
  return {
    name: 'BoardBack',
    companyName: 'BoardBack Pty Ltd',
    abn: '51824753556',
    address: '2 Return Lane, Smithfield NSW 2164',
    phone: '1300 000 000',
    email: 'accounts@boardback.com.au',
    colour: '#0f5c7a',
    invoicePrefix: 'BBK',
    paymentTermsDays: 14,
    paymentTermsText: 'Payment due within 14 days.',
    footerText: 'BoardBack Pty Ltd',
    bankAccountName: 'BoardBack Pty Ltd',
    bankBsb: '062-000',
    bankAccount: '12345678',
    showGbcaBadge: false,
    certificateOutcomeText: '',
    ...overrides,
  };
}

/** The issue paths a payload is refused on, through the contract the API validates with. */
function refusedOn(overrides: Partial<BrandWrite>): string[] {
  const result = BrandWriteSchema.safeParse(draft(overrides));
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

/* ── The rules the form and the API share ───────────────────────────────── */

describe('a brand’s details', () => {
  it('accepts a complete brand', () => {
    expect(refusedOn({})).toEqual([]);
  });

  it('refuses an ABN that is not eleven digits, or fails the checksum', () => {
    expect(refusedOn({ abn: '5182475' })).toContain('abn');
    expect(refusedOn({ abn: '11111111111' })).toContain('abn');
  });

  it('accepts an ABN typed with spaces, and stores the digits', () => {
    const parsed = BrandWriteSchema.parse(draft({ abn: '51 824 753 556' }));
    expect(parsed.abn).toBe('51824753556');
  });

  it('allows a blank ABN, but not an ABN with no company to belong to', () => {
    expect(refusedOn({ abn: '', companyName: '' })).toEqual([]);
    expect(refusedOn({ companyName: '' })).toContain('companyName');
  });

  it('refuses a BSB with no account number, and the reverse', () => {
    expect(refusedOn({ bankAccount: '' })).toContain('bankAccount');
    expect(refusedOn({ bankBsb: '' })).toContain('bankBsb');
  });

  it('refuses a BSB that is not six digits, with or without the hyphen', () => {
    expect(refusedOn({ bankBsb: '08234' })).toContain('bankBsb');
    expect(refusedOn({ bankBsb: '082343' })).toEqual([]);
    expect(refusedOn({ bankBsb: '082-343' })).toEqual([]);
  });

  it('refuses bank details with no account name', () => {
    expect(refusedOn({ bankAccountName: '' })).toContain('bankAccountName');
  });

  it('allows every payment field blank together', () => {
    expect(refusedOn({ bankBsb: '', bankAccount: '', bankAccountName: '' })).toEqual([]);
  });

  it('keeps the prefix to letters, digits and hyphens, and short', () => {
    expect(refusedOn({ invoicePrefix: 'PG/A' })).toContain('invoicePrefix');
    expect(refusedOn({ invoicePrefix: 'TOOLONGPREFIX' })).toContain('invoicePrefix');
    expect(refusedOn({ invoicePrefix: '' })).toEqual([]);
  });

  it('keeps payment terms between 0 and 90 whole days', () => {
    expect(refusedOn({ paymentTermsDays: -1 })).toContain('paymentTermsDays');
    expect(refusedOn({ paymentTermsDays: 91 })).toContain('paymentTermsDays');
    expect(refusedOn({ paymentTermsDays: 7.5 })).toContain('paymentTermsDays');
    expect(refusedOn({ paymentTermsDays: 0 })).toEqual([]);
  });

  it('refuses a malformed email or colour', () => {
    expect(refusedOn({ email: 'accounts@' })).toContain('email');
    expect(refusedOn({ colour: 'green' })).toContain('colour');
  });

  /*
   * The certificate's "Material & recycling outcome" (Matt, 2 Nov). The PDF's
   * font prints Windows-1252 only — one tick or emoji would stop every
   * certificate on the brand being drawn, so it is refused at the form.
   */
  it('takes outcome wording with bullets, bold and typographic punctuation', () => {
    expect(
      refusedOn({
        certificateOutcomeText:
          '- Material Type: Plasterboard\n- **100% recycled** — “certified” by BoardBack’s team…',
      }),
    ).toEqual([]);
  });

  it('refuses outcome wording the certificate cannot print, and says which character', () => {
    const result = BrandWriteSchema.safeParse(draft({ certificateOutcomeText: 'Recycled ✓' }));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({ path: ['certificateOutcomeText'] });
    expect(result.error?.issues[0]?.message).toContain('“✓” cannot be printed');
  });

  it('keeps the outcome wording short enough to stay on one page', () => {
    expect(refusedOn({ certificateOutcomeText: 'x'.repeat(1501) })).toContain(
      'certificateOutcomeText',
    );
  });
});

/* ── Who may do what ───────────────────────────────────────────────────── */

describe('who may read and change brands', () => {
  it('lets every staff member read them — the pickers need them', async () => {
    await expect(brandService.list(OFFICE)).resolves.toHaveLength(3);
  });

  it('refuses a customer', async () => {
    await expect(brandService.list(CUSTOMER)).rejects.toMatchObject({ status: 403 });
  });

  it('lets only a super admin change them', async () => {
    await expect(brandService.create(draft(), OPERATIONS)).rejects.toMatchObject({ status: 403 });
    await expect(
      brandService.update(BRAND.plastago, draft({ name: 'PlastaGo' }), OFFICE),
    ).rejects.toMatchObject({ status: 403 });
    await expect(brandService.archive(BRAND.easylift, OPERATIONS)).rejects.toMatchObject({
      status: 403,
    });
    expect(brands.rows.size).toBe(3);
  });
});

/* ── Adding and editing ────────────────────────────────────────────────── */

describe('adding and editing a brand', () => {
  it('adds one, trading, with what was typed', async () => {
    const created = await brandService.create(draft(), SUPER);

    expect(created).toMatchObject({
      name: 'BoardBack',
      invoicePrefix: 'BBK',
      paymentTermsDays: 14,
      active: true,
      logoUrl: null,
      gbcaBadgeUrl: null,
    });
  });

  it('refuses a second brand with the same name, whatever the case', async () => {
    await expect(brandService.create(draft({ name: 'plastago' }), SUPER)).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'name' }],
    });
  });

  it('refuses a prefix another brand already prints', async () => {
    // The fake PlastaGo prints "PGA".
    await expect(brandService.create(draft({ invoicePrefix: 'pga' }), SUPER)).rejects.toMatchObject(
      { status: 422, issues: [{ path: 'invoicePrefix' }] },
    );
  });

  it('lets a brand keep its own name and prefix when it is edited', async () => {
    const plastago = brands.rows.get(BRAND.plastago)!;
    const updated = await brandService.update(
      BRAND.plastago,
      draft({ name: plastago.name, invoicePrefix: plastago.invoicePrefix, phone: '02 9111 2222' }),
      SUPER,
    );
    expect(updated.phone).toBe('02 9111 2222');
  });

  it('404s on a brand that does not exist', async () => {
    await expect(
      brandService.update('0000000000000000000000ff', draft(), SUPER),
    ).rejects.toMatchObject({ status: 404 });
  });

  /*
   * ⚠️ The badge prints an IMAGE. Ticked with none uploaded, every document
   * would claim a GBCA membership while showing nothing.
   */
  it('will not switch the GBCA badge on until a badge image is uploaded', async () => {
    await expect(brandService.create(draft({ showGbcaBadge: true }), SUPER)).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'showGbcaBadge' }],
    });

    const plastago = brands.rows.get(BRAND.plastago)!;
    const current = draft({ name: plastago.name, invoicePrefix: plastago.invoicePrefix });
    await expect(
      brandService.update(BRAND.plastago, { ...current, showGbcaBadge: true }, SUPER),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'showGbcaBadge' }] });

    plastago.gbcaBadgeKey = 'plastago/brands/x/gbca-badge/1.png';
    await expect(
      brandService.update(BRAND.plastago, { ...current, showGbcaBadge: true }, SUPER),
    ).resolves.toMatchObject({ showGbcaBadge: true });
  });
});

/* ── Archiving ─────────────────────────────────────────────────────────── */

describe('archiving a brand', () => {
  it('refuses while an active customer still trades on it', async () => {
    brands.activeAccounts.set(BRAND.easylift, 2);

    await expect(brandService.archive(BRAND.easylift, SUPER)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('2 active customers'),
    });
    expect(brands.rows.get(BRAND.easylift)?.active).toBe(true);
  });

  it('refuses while a switched-on freight item is invoiced under it (6 Nov)', async () => {
    brands.activeItems.set(BRAND.easylift, 3);

    await expect(brandService.archive(BRAND.easylift, SUPER)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('3 freight items'),
    });
    expect(brands.rows.get(BRAND.easylift)?.active).toBe(true);
    brands.activeItems.delete(BRAND.easylift);
  });

  it('refuses the last trading brand — nothing could be booked without one', async () => {
    await brandService.archive(BRAND.easylift, SUPER);

    await expect(brandService.archive(BRAND.plastago, SUPER)).rejects.toMatchObject({
      status: 409,
    });
    expect(brands.rows.get(BRAND.plastago)?.active).toBe(true);
  });

  it('archives and restores, never deleting', async () => {
    await expect(brandService.archive(BRAND.easylift, SUPER)).resolves.toMatchObject({
      active: false,
    });
    await expect(brandService.restore(BRAND.easylift, SUPER)).resolves.toMatchObject({
      active: true,
    });
    expect(brands.rows.size).toBe(3);
  });
});

/* ── The logo and the GBCA badge ───────────────────────────────────────── */

describe('a brand’s images', () => {
  const PNG = { contentType: 'image/png' as const, contentLength: 1024 };

  it('hands back somewhere to PUT the bytes, under this brand, without changing anything yet', async () => {
    const ticket = await brandService.presignImage(BRAND.plastago, 'logo', PNG, SUPER);

    expect(ticket.key).toMatch(new RegExp(`brands/${BRAND.plastago}/logo/`));
    expect(brands.rows.get(BRAND.plastago)?.logoKey).toBe('');
  });

  it('stores the key once the bytes are confirmed, and removes the old image after', async () => {
    const first = await brandService.presignImage(BRAND.plastago, 'logo', PNG, SUPER);
    storedObjects.add(first.key);
    await brandService.confirmImage(BRAND.plastago, 'logo', first.key, SUPER);

    const second = await brandService.presignImage(BRAND.plastago, 'logo', PNG, SUPER);
    storedObjects.add(second.key);
    const brand = await brandService.confirmImage(BRAND.plastago, 'logo', second.key, SUPER);

    expect(brands.rows.get(BRAND.plastago)?.logoKey).toBe(second.key);
    expect(brand.logoUrl).toContain(second.key);
    expect(removedObjects).toEqual([first.key]);
  });

  it('refuses another brand’s image, the other slot, or a PDF posing as one', async () => {
    const elsewhere = `plastago/brands/${BRAND.easylift}/logo/1.png`;
    const otherSlot = `plastago/brands/${BRAND.plastago}/gbca-badge/1.png`;
    const preview = 'plastago/settings/singleton/template-preview/1.pdf';
    for (const key of [elsewhere, otherSlot, preview]) storedObjects.add(key);

    for (const key of [elsewhere, otherSlot, preview]) {
      await expect(
        brandService.confirmImage(BRAND.plastago, 'logo', key, SUPER),
      ).rejects.toMatchObject({ status: 422, issues: [{ path: 'key' }] });
    }
    expect(brands.rows.get(BRAND.plastago)?.logoKey).toBe('');
  });

  it('refuses a key whose bytes never arrived', async () => {
    const ticket = await brandService.presignImage(BRAND.plastago, 'logo', PNG, SUPER);

    await expect(
      brandService.confirmImage(BRAND.plastago, 'logo', ticket.key, SUPER),
    ).rejects.toMatchObject({ status: 422 });
    expect(brands.rows.get(BRAND.plastago)?.logoKey).toBe('');
  });

  it('switches the badge off when its image is removed', async () => {
    const ticket = await brandService.presignImage(BRAND.plastago, 'gbca-badge', PNG, SUPER);
    storedObjects.add(ticket.key);
    await brandService.confirmImage(BRAND.plastago, 'gbca-badge', ticket.key, SUPER);
    brands.rows.get(BRAND.plastago)!.showGbcaBadge = true;

    const brand = await brandService.removeImage(BRAND.plastago, 'gbca-badge', SUPER);

    expect(brand).toMatchObject({ gbcaBadgeUrl: null, showGbcaBadge: false });
    expect(removedObjects).toEqual([ticket.key]);
  });

  it('refuses anyone but a super admin', async () => {
    await expect(
      brandService.presignImage(BRAND.plastago, 'logo', PNG, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    await expect(brandService.removeImage(BRAND.plastago, 'logo', OFFICE)).rejects.toMatchObject({
      status: 403,
    });
  });
});
