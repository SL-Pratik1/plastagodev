import type { Brand, BrandWrite } from '@plastago/shared';
import type { BrandLetterhead } from '../../src/domains/brands/brand.repository.js';

/**
 * The brands the unit suites run against (2 Nov) — ids, not slugs, because a
 * brand is a record with a Mongo id now. The keys are only the tests' names
 * for them.
 */
export const BRAND = {
  plastago: '0000000000000000000000b1',
  easylift: '0000000000000000000000b2',
  brickgo: '0000000000000000000000b3',
} as const;

/** PlastaGo with a complete letterhead — enough for an invoice to be a tax invoice. */
export function plastagoLetterhead(overrides: Partial<BrandLetterhead> = {}): BrandLetterhead {
  return {
    id: BRAND.plastago,
    name: 'PlastaGo',
    companyName: 'Plasta-Go Pty Ltd',
    abn: '51824753556',
    address: '1 Recycling Way, Smithfield NSW 2164',
    phone: '1300 395 438',
    email: 'accounts@plastago.com.au',
    colour: '#1a4d3a',
    invoicePrefix: 'PGA',
    paymentTermsDays: 7,
    paymentTermsText: 'Payment due within 7 days.',
    footerText: 'PlastaGo Pty Ltd',
    bankAccountName: 'Plasta-Go Pty Ltd',
    bankBsb: '062-000',
    bankAccount: '12345678',
    logoKey: '',
    gbcaBadgeKey: '',
    showGbcaBadge: false,
    // Blank: certificates print the standard wording in the brand's name.
    certificateOutcomeText: '',
    active: true,
    ...overrides,
  };
}

function letterhead(id: string, name: string, active: boolean): BrandLetterhead {
  return {
    ...plastagoLetterhead(),
    id,
    name,
    companyName: '',
    abn: '',
    invoicePrefix: '',
    active,
  };
}

/**
 * An in-memory `brandRepository`. `rows` is exposed so a test can arrange a
 * brand (archive one, blank an ABN) and assert what a write did.
 */
export function createFakeBrandRepository(
  seed: readonly BrandLetterhead[] = [
    plastagoLetterhead(),
    letterhead(BRAND.easylift, 'EasyLift', true),
    letterhead(BRAND.brickgo, 'BrickGo', false),
  ],
) {
  const rows = new Map(seed.map((row) => [row.id, { ...row }]));
  let nextId = 0xc0;

  const toBrand = (row: BrandLetterhead): Brand => {
    const { logoKey, gbcaBadgeKey, ...rest } = row;
    return {
      ...rest,
      logoUrl: logoKey === '' ? null : `https://storage.test/${logoKey}`,
      gbcaBadgeUrl: gbcaBadgeKey === '' ? null : `https://storage.test/${gbcaBadgeKey}`,
      accountCount: 0,
      freightItemCount: 0,
    };
  };

  const repository = {
    list: () => Promise.resolve([...rows.values()].map(toBrand)),
    get: (id: string) => Promise.resolve(rows.has(id) ? toBrand(rows.get(id)!) : null),
    findLetterhead: (id: string) => Promise.resolve(rows.get(id) ?? null),
    findLetterheads: (ids: readonly string[]) =>
      Promise.resolve(
        new Map(ids.filter((id) => rows.has(id)).map((id) => [id, rows.get(id)!] as const)),
      ),
    findIdByName: (name: string) =>
      Promise.resolve(
        [...rows.values()].find((row) => row.name.toLowerCase() === name.toLowerCase())?.id ?? null,
      ),
    findIdByPrefix: (prefix: string) =>
      Promise.resolve(
        prefix === ''
          ? null
          : ([...rows.values()].find(
              (row) => row.invoicePrefix.toLowerCase() === prefix.toLowerCase(),
            )?.id ?? null),
      ),
    create: (input: BrandWrite) => {
      const id = (nextId++).toString(16).padStart(24, '0');
      rows.set(id, {
        ...letterhead(id, input.name, true),
        ...input,
        logoKey: '',
        gbcaBadgeKey: '',
      });
      return Promise.resolve(id);
    },
    update: (id: string, input: BrandWrite) => {
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, ...input });
      return Promise.resolve();
    },
    setActive: (id: string, active: boolean) => {
      const row = rows.get(id);
      if (row) row.active = active;
      return Promise.resolve();
    },
    setLogoKey: (id: string, key: string) => {
      const row = rows.get(id);
      if (row) row.logoKey = key;
      return Promise.resolve();
    },
    setGbcaBadgeKey: (id: string, key: string) => {
      const row = rows.get(id);
      if (row) {
        row.gbcaBadgeKey = key;
        if (key === '') row.showGbcaBadge = false;
      }
      return Promise.resolve();
    },
    /** Arranged by the test — see `activeAccounts`. */
    countActiveAccounts: (id: string) => Promise.resolve(activeAccounts.get(id) ?? 0),
    /** Arranged by the test — see `activeItems`. */
    countActiveFreightItems: (id: string) => Promise.resolve(activeItems.get(id) ?? 0),
    countActive: () => Promise.resolve([...rows.values()].filter((row) => row.active).length),
    activeIds: () =>
      Promise.resolve([...rows.values()].filter((row) => row.active).map((row) => row.id)),
  };

  /** Active customers per brand, for the archive guard. */
  const activeAccounts = new Map<string, number>();
  /** Switched-on freight items per brand, for the same guard (6 Nov). */
  const activeItems = new Map<string, number>();

  return { repository, rows, activeAccounts, activeItems };
}
