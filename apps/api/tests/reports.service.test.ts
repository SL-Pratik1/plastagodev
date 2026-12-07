import type { PickupVolumeFilters, ReportFilters, Role } from '@plastago/shared';
import { ZONE } from './helpers/fake-settings.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Reporting (M9.1–M9.3, M9.6) and diversion certificates (M9.5 · F52).
 *
 * ── What is actually under test ───────────────────────────────────────────
 * Certificates, mostly. They go into builders' Green Star and NABERS
 * submissions, so the rules that matter are: the tonnage comes from the
 * WEIGHBRIDGE and never from the priced m², one job can never be certified
 * twice, and an issued certificate can never change.
 *
 * The reports themselves are tested for the arithmetic that would quietly be
 * wrong — a null weight reported as zero, a margin divided by nothing.
 */

let created: Array<Record<string, unknown>> = [];
let issued: Array<{ id: string; issuedTo: string | null; by: string }> = [];
let scopesSeen: Array<string | null> = [];
let pickupFiltersSeen: PickupVolumeFilters[] = [];
let filtersSeen: ReportFilters[] = [];
/** The highest certificate number so far, as the repository reports it, per call. */
let nextNumbers: number[] = [];
/** What each write reports: a clash on a unique field, else written. */
let createClashes: Array<'reference' | 'job'> = [];
let yearsAsked: number[] = [];

/** What the repository reports back. Set per test. */
let figures: {
  jobs: number;
  areaM2: number | null;
  weightKg: number;
  siteName: string | null;
  brandIds: string[];
  /** How many of the jobs carried an m² (24 Nov). */
  areaJobs: number;
  weighingMethod?: 'crane-scale' | 'weighbridge' | 'both';
} = {
  jobs: 3,
  areaM2: 2400,
  areaJobs: 3,
  weightKg: 4250,
  siteName: 'Lot 214',
  brandIds: [],
};
let certificateExists = false;
let storedCertificate: Record<string, unknown> | null = null;
let issueMatches = true;
let accountFound = true;
/** Matt, 21 Oct — whether the account has "Receives certificates" ticked. */
let receivesCertificates = true;
/** Matt, 2 Nov — emailed, or portal only, and to whom. */
let certificateDelivery: 'email' | 'portal' = 'email';
let certificateEmails: string[] = ['sustainability@clarendon.com.au'];
/** Matt, 16 Nov — what their certificates show, chosen on the customer (24 Nov). */
let certificateType: 'm2-and-kg' | 'kg-only' = 'm2-and-kg';
/** 7 Dec — what the customer is shown: every job's kg, or per-kg jobs' only. */
let captureMode: 'area-only' | 'area-and-weight' = 'area-and-weight';
/** Whose kg each repository read was asked for, in call order (7 Dec). */
let weightsShown: Array<string | undefined> = [];

/** The site, pickup and docket a job-scoped certificate freezes. */
let jobContext: Record<string, unknown> | null = {
  jobNumber: 10_482,
  siteName: 'Lot 214',
  siteAddress: '42 Wattle St, Riverstone',
  collectedOn: '2026-09-02',
  docketNumber: 'WB-884213',
  tippedOffAt: new Date('2026-09-02T15:20:00.000Z'),
};

/** What the automatic path finds on a run. */
let certifiableJobs: Array<{ jobId: string; accountId: string; completedOn: string }> = [];

/** Null means the issued certificate has no rendered PDF yet. */
let storedPdfKey: string | null = 'certificates/cert1/pdf.pdf';
/** Makes the bucket refuse a write, so the "no PDF" path is real. */
let storageFails = false;
/** Makes the eligibility lookup blow up, so the never-throws claim is real. */
let certifiableJobsThrows = false;
let recordedPdfs: Array<{ id: string; key: string }> = [];
let storagePuts: string[] = [];
let sentEmails: Array<{ to: string; subject: string; attachments: number }> = [];

vi.mock('../src/domains/reports/report.repository.js', () => ({
  reportRepository: {
    pickupVolumes: (filters: PickupVolumeFilters, shown?: string) => {
      pickupFiltersSeen.push(filters);
      weightsShown.push(shown);
      return Promise.resolve({
        rows: [
          {
            jobId: '6ae8723d6d76ba90a4e67e01',
            jobNumber: 61_338,
            customer: 'Clarendon Homes (NSW) Pty Ltd',
            zone: 'Sydney',
            pickedUpOn: '2026-08-13',
            jobRef: '29917622/097',
            address: 'Lot 143 (#8) Chestnut Close',
            suburb: 'Minmi',
            areaM2: 1059.4049,
            // An apportioned share — not a whole kilogram.
            weightKg: 615.6,
          },
        ],
        truncated: false,
        byDay: [{ date: '2026-08-13', jobs: 1, weightKg: 615.6 }],
        byZone: [{ zoneId: ZONE.sydney, label: 'Sydney', jobs: 1, weightKg: 615.6 }],
        totalJobs: 1,
        totalAreaM2: 1059.4049,
        totalWeightKg: 615.6,
      });
    },
    volume: (filters: ReportFilters, shown?: string) => {
      filtersSeen.push(filters);
      weightsShown.push(shown);
      return Promise.resolve([
        {
          key: 'acc1',
          label: 'Clarendon Homes',
          jobs: 4,
          areaM2: 3200.44,
          weightKg: 5200,
          bags: 6,
          chargesCents: 140_000,
        },
        {
          key: 'acc2',
          label: 'Wisdom Homes',
          jobs: 2,
          areaM2: 900,
          // An m²-only account — nothing was weighed.
          weightKg: null,
          bags: 0,
          chargesCents: 44_000,
        },
      ]);
    },
    byMonth: () => Promise.resolve([{ month: '2026-09', jobs: 6, areaM2: 4100.44 }]),
    byZone: () =>
      Promise.resolve([
        { zoneId: ZONE.sydney, jobs: 4, areaM2: 3200, revenueCents: 140_000 },
        // A zone with no jobs — the average must not divide by zero.
        { zoneId: ZONE.newcastle, jobs: 0, areaM2: 0, revenueCents: 0 },
      ]),
    financial: () =>
      Promise.resolve([
        {
          key: 'acc1',
          label: 'Clarendon Homes',
          jobs: 4,
          baseRevenueCents: 140_000,
          additionalCents: 18_000,
        },
      ]),
    listCertificates: (_query: unknown, accountId: string | null) => {
      scopesSeen.push(accountId);
      return Promise.resolve({
        data: [],
        meta: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      });
    },
    findCertificate: () => Promise.resolve(storedCertificate),
    certificateCoverage: () =>
      Promise.resolve({
        accountId: 'acc1',
        from: '2026-09-01',
        to: '2026-09-30',
        jobId: null,
        siteName: null,
      }),
    // Crane-weighed unless a test says otherwise (16 Nov).
    certificateFigures: (input: { shown?: string }) => {
      weightsShown.push(input.shown);
      return Promise.resolve({ weighingMethod: 'crane-scale' as const, ...figures });
    },
    createCertificate: (input: Record<string, unknown>) => {
      const clash = createClashes.shift();
      if (clash) return Promise.resolve({ taken: clash });
      created.push(input);
      return Promise.resolve({ id: 'cert1' });
    },
    issueCertificate: (id: string, issuedTo: string | null, by: string) => {
      if (!issueMatches) return Promise.resolve(false);
      issued.push({ id, issuedTo, by });
      return Promise.resolve(true);
    },
    certificateExistsForJob: () => Promise.resolve(certificateExists),
    nextReferenceNumber: (year: number) => {
      yearsAsked.push(year);
      return Promise.resolve(nextNumbers.shift() ?? 41);
    },
    certificateJobContext: () => Promise.resolve(jobContext),
    certifiableJobsOnRun: () =>
      certifiableJobsThrows
        ? Promise.reject(new Error('mongo unavailable'))
        : Promise.resolve(certifiableJobs),
    certificateStorageKey: () => Promise.resolve(storedPdfKey),
    recordCertificatePdf: (id: string, key: string) => {
      recordedPdfs.push({ id, key });
      return Promise.resolve();
    },
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: () =>
      Promise.resolve(
        accountFound
          ? {
              id: 'acc1',
              name: 'Clarendon Homes',
              // Whose letterhead the certificate prints (2 Nov).
              brandId: '0000000000000000000000b1',
              // "ISSUED TO" prints the customer's own address (2 Nov).
              addressLine: 'Level 2, 40 Darcy Road',
              suburb: 'Westmead',
              postcode: '2145',
              certificateEmails,
              receivesCertificates,
              certificateDelivery,
              certificateType,
              captureMode,
            }
          : null,
      ),
  },
}));

/*
 * The brand a certificate is issued under. Real enough that the renderer runs
 * for real in these tests — the PDF is drawn, not stubbed, so a layout change
 * that throws is caught here.
 */
vi.mock('../src/domains/brands/brand.repository.js', async () => {
  const { createFakeBrandRepository } = await import('./helpers/fake-brands.js');
  return { brandRepository: createFakeBrandRepository().repository };
});

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    get: () =>
      Promise.resolve({
        pricing: { assumedCostPerJob: '100.00' },
        // Who signs. The letterhead is the brand's now — see the brand mock above.
        invoicing: {
          certificateSignatureName: 'Matt Ryan',
          certificateSignatureTitle: 'Director',
          certificateSignatureKey: '',
        },
      }),
  },
}));

vi.mock('../src/integrations/storage.js', () => ({
  buildKey: (input: { ownerId: string }) => `certificates/${input.ownerId}/pdf.pdf`,
  getStorage: () => ({
    put: (key: string) => {
      if (storageFails) return Promise.reject(new Error('bucket unavailable'));
      storagePuts.push(key);
      return Promise.resolve();
    },
    get: () => Promise.resolve([Buffer.from('%PDF-1.7 stored')]),
    presignDownload: (key: string) => Promise.resolve(`https://storage.test/${key}?signed`),
  }),
}));

vi.mock('../src/integrations/messaging.js', () => ({
  getMailer: () => ({
    send: (email: { to: string; subject: string; attachments?: unknown[] }) => {
      sentEmails.push({
        to: email.to,
        subject: email.subject,
        attachments: email.attachments?.length ?? 0,
      });
      return Promise.resolve();
    },
  }),
}));

const { reportService } = await import('../src/domains/reports/report.service.js');

const OPERATIONS = {
  userId: 'usr0000000000000000000o1',
  name: 'Renee Alvarez',
  roles: ['operations'] as Role[],
  accountId: null,
};

const OFFICE = {
  userId: 'usr0000000000000000000f1',
  name: 'Priya Raman',
  roles: ['office-staff'] as Role[],
  accountId: null,
};

const CUSTOMER = {
  userId: 'usr0000000000000000000c1',
  name: 'Angela Fitzgerald',
  roles: ['customer-administrator'] as Role[],
  accountId: 'acc-mine',
};

function filters(overrides: Partial<ReportFilters> = {}): ReportFilters {
  return {
    from: '2026-09-01',
    to: '2026-09-30',
    accountId: null,
    suburb: null,
    zoneId: null,
    driverId: null,
    ...overrides,
  };
}

function certificate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cert1',
    reference: 'PG-CERT-2026-0041',
    scope: 'account',
    state: 'draft',
    accountId: 'acc1',
    accountName: 'Clarendon Homes',
    accountAddress: 'Level 2, 40 Darcy Road, Westmead 2145',
    brandId: '0000000000000000000000b1',
    siteName: null,
    jobNumber: null,
    poNumber: null,
    periodFrom: '2026-09-01',
    periodTo: '2026-09-30',
    jobs: 3,
    areaM2: 2400,
    kgDiverted: 4250,
    weightBasis: 'weighed',
    weighingMethod: 'crane-scale',
    siteAddress: null,
    collectedOn: null,
    collectedAt: null,
    docketNumber: null,
    tippedOffAt: null,
    issuedAt: null,
    issuedTo: null,
    issuedByName: null,
    hasPdf: false,
    ...overrides,
  };
}

beforeEach(() => {
  created = [];
  nextNumbers = [];
  createClashes = [];
  yearsAsked = [];
  issued = [];
  scopesSeen = [];
  pickupFiltersSeen = [];
  filtersSeen = [];
  weightsShown = [];
  captureMode = 'area-and-weight';
  figures = {
    jobs: 3,
    areaM2: 2400,
    areaJobs: 3,
    weightKg: 4250,
    siteName: 'Lot 214',
    brandIds: [],
    weighingMethod: 'crane-scale',
  };
  certificateExists = false;
  storedCertificate = certificate();
  issueMatches = true;
  accountFound = true;
  receivesCertificates = true;
  certificateDelivery = 'email';
  certificateEmails = ['sustainability@clarendon.com.au'];
  certificateType = 'm2-and-kg';
  jobContext = {
    jobNumber: 10_482,
    siteName: 'Lot 214',
    siteAddress: '42 Wattle St, Riverstone',
    poNumber: '79901234/56',
    collectedOn: '2026-09-02',
    collectedAt: new Date('2026-09-02T05:25:00.000Z'),
    docketNumber: 'WB-884213',
    tippedOffAt: new Date('2026-09-02T15:20:00.000Z'),
  };
  certifiableJobs = [];
  storedPdfKey = 'certificates/cert1/pdf.pdf';
  recordedPdfs = [];
  storagePuts = [];
  sentEmails = [];
  storageFails = false;
  certifiableJobsThrows = false;
});

describe('volume (M9.1)', () => {
  it('totals jobs, area and charges', async () => {
    const report = await reportService.monthlyVolume(filters(), OFFICE);

    expect(report.totalJobs).toBe(6);
    expect(report.totalAreaM2).toBe(4100.4);
    expect(report.totalChargesExGst).toBe('1840.00');
  });

  /*
   * ⚠️ Null, not zero. An m²-only account (M2.3) recovered kilograms nobody
   * measured — reporting 0 kg reads as "we diverted nothing", which is a
   * different and wrong claim.
   */
  it('reports null weight for an account that records none', async () => {
    const report = await reportService.monthlyVolume(filters(), OFFICE);

    expect(report.rows[0]?.weightKg).toBe(5200);
    expect(report.rows[1]?.weightKg).toBeNull();
  });

  it('refuses a backwards range', async () => {
    await expect(
      reportService.monthlyVolume(filters({ from: '2026-09-30', to: '2026-09-01' }), OFFICE),
    ).rejects.toMatchObject({ status: 422 });
  });

  /* An unbounded range is how one request aggregates every job ever done. */
  it('refuses a range longer than three years', async () => {
    await expect(
      reportService.monthlyVolume(filters({ from: '2016-01-01', to: '2026-01-01' }), OFFICE),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('zones (M9.3)', () => {
  it('averages job value per zone', async () => {
    const report = await reportService.zoneVolume(filters(), OFFICE);

    expect(report.rows[0]?.averageJobValueExGst).toBe('350.00');
  });

  /* Dividing by zero jobs renders NaN, which looks like a number. */
  it('does not divide by zero on an empty zone', async () => {
    const report = await reportService.zoneVolume(filters(), OFFICE);

    expect(report.rows[1]?.averageJobValueExGst).toBe('0.00');
  });
});

describe('financial (M9.6)', () => {
  it('splits base from additional and applies the assumed cost', async () => {
    const report = await reportService.financial(filters(), OPERATIONS);

    const row = report.byAccount[0];
    expect(row?.baseRevenueExGst).toBe('1400.00');
    expect(row?.additionalServicesExGst).toBe('180.00');
    expect(row?.totalRevenueExGst).toBe('1580.00');
    // 4 jobs × $100 assumed.
    expect(row?.assumedCostExGst).toBe('400.00');
    expect(row?.marginExGst).toBe('1180.00');
  });

  /*
   * ⚠️ The cost is an ASSUMPTION, surfaced so the screen can say so. A margin
   * presented as measured, on a cost nobody measured, is worse than none.
   */
  it('returns the assumed cost so the screen can label it', async () => {
    const report = await reportService.financial(filters(), OPERATIONS);

    expect(report.assumedCostPerJobExGst).toBe('100.00');
  });

  /* Margin is narrower than volume. */
  it('keeps office staff out of the margin report', async () => {
    await expect(reportService.financial(filters(), OFFICE)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('does not double-count by adding both groupings', async () => {
    const report = await reportService.financial(filters(), OPERATIONS);

    // Totalled from the account grouping only — the same jobs appear in both.
    expect(report.totalRevenueExGst).toBe('1580.00');
  });
});

describe('Pickup Volumes (Matt, 2 Nov)', () => {
  const pickupFilters = (overrides: Partial<PickupVolumeFilters> = {}): PickupVolumeFilters => ({
    from: '2026-08-01',
    to: '2026-08-31',
    accountIds: ['acc1', 'acc2'],
    freightItemIds: [],
    suburb: null,
    zoneId: null,
    driverId: null,
    ...overrides,
  });

  it('prints whole kilograms and two-decimal m², as Matt’s sheet does', async () => {
    const report = await reportService.pickupVolumes(pickupFilters(), OFFICE);

    expect(report.rows[0]).toMatchObject({ weightKg: 616, areaM2: 1059.4 });
    expect(report.byDay[0]?.weightKg).toBe(616);
    expect(report.byZone[0]?.weightKg).toBe(616);
    expect(report).toMatchObject({ totalWeightKg: 616, totalAreaM2: 1059.4 });
  });

  it('passes several customers through for the office', async () => {
    await reportService.pickupVolumes(pickupFilters(), OFFICE);
    expect(pickupFiltersSeen[0]?.accountIds).toEqual(['acc1', 'acc2']);
  });

  it('refuses a period that ends before it starts', async () => {
    await expect(
      reportService.pickupVolumes(pickupFilters({ from: '2026-09-01', to: '2026-08-01' }), OFFICE),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('keeps a customer to their own account, whatever they ask for', async () => {
    await reportService.pickupVolumes(pickupFilters({ accountIds: [] }), CUSTOMER);
    expect(pickupFiltersSeen[0]?.accountIds).toEqual(['acc-mine']);
  });
});

describe('a customer cannot widen a report', () => {
  /*
   * ⚠️ A customer supplying somebody else's account id — or none, which is
   * everybody's — must not see past their own.
   */
  it('forces their own account onto the filters', async () => {
    await reportService.monthlyVolume(filters({ accountId: 'acc-someone-else' }), CUSTOMER);

    expect(filtersSeen[0]?.accountId).toBe('acc-mine');
  });

  it('forces it even when none was supplied', async () => {
    await reportService.monthlyVolume(filters({ accountId: null }), CUSTOMER);

    expect(filtersSeen[0]?.accountId).toBe('acc-mine');
  });

  it('fails closed when a customer session carries no account', async () => {
    await reportService.monthlyVolume(filters(), { ...CUSTOMER, accountId: null });

    expect(filtersSeen[0]?.accountId).toBe('000000000000000000000000');
  });

  it('scopes their certificate list to their own account', async () => {
    await reportService.certificates({ page: 1, pageSize: 20 }, CUSTOMER);

    expect(scopesSeen[0]).toBe('acc-mine');
  });

  it('does not scope the office', async () => {
    await reportService.certificates({ page: 1, pageSize: 20 }, OFFICE);

    expect(scopesSeen[0]).toBeNull();
  });
});

/*
 * 7 Dec — every bagged job is weighed now, m²-only customers' included. A
 * customer shown square metres only gets kg on per-kg jobs alone, in every
 * report and on every certificate; the office still sees every kg.
 */
describe('the kg a customer is shown (7 Dec)', () => {
  it('asks for per-kg jobs’ kg only, on the portal report of a customer shown m² only', async () => {
    captureMode = 'area-only';

    await reportService.monthlyVolume(filters(), CUSTOMER);

    expect(weightsShown).toEqual(['per-kg']);
  });

  it('asks for every kg for a customer shown m² and kg', async () => {
    await reportService.monthlyVolume(filters(), CUSTOMER);

    expect(weightsShown).toEqual(['every']);
  });

  it('asks for every kg for the office, whatever the customer is shown', async () => {
    captureMode = 'area-only';

    await reportService.monthlyVolume(filters(), OFFICE);
    await reportService.pickupVolumes(
      {
        from: '2026-08-01',
        to: '2026-08-31',
        accountIds: ['acc1'],
        freightItemIds: [],
        suburb: null,
        zoneId: null,
        driverId: null,
      },
      OFFICE,
    );

    expect(weightsShown).toEqual(['every', 'every']);
  });

  it('fails closed for a customer session with no account', async () => {
    await reportService.monthlyVolume(filters(), { ...CUSTOMER, accountId: null });

    expect(weightsShown).toEqual(['per-kg']);
  });

  it('certifies only per-kg jobs for a customer shown m² only', async () => {
    captureMode = 'area-only';
    figures = { ...figures, jobs: 1, weightKg: 240 };

    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OPERATIONS,
    );

    expect(weightsShown).toEqual(['per-kg']);
  });

  it('says why there is nothing to certify for a customer shown m² only', async () => {
    captureMode = 'area-only';
    figures = { ...figures, jobs: 0, weightKg: 0 };

    await expect(
      reportService.prepareCertificate(
        { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
        OPERATIONS,
      ),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/charged per kg/) });
  });
});

describe('⚠️ certificates (M9.5 · F52)', () => {
  /*
   * The tonnage is what an auditor checks. It comes from the reconciled
   * weighbridge figure (M4.4), never from the m² used for pricing.
   */
  it('records the recovered weight in whole kilograms, not rounded tonnes (2 Nov)', async () => {
    figures = {
      jobs: 3,
      areaM2: 2400,
      areaJobs: 3,
      weightKg: 4250.4,
      siteName: 'Lot 214',
      brandIds: [],
    };

    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

    // 4,250 kg — no longer "4.3 t", which hid 50 kg either way.
    expect(created[0]?.kgDiverted).toBe(4250);
    expect(created[0]).not.toHaveProperty('tonnesDiverted');
  });

  it('freezes the brand, the customer’s address, the PO and the collection time (2 Nov)', async () => {
    await reportService.prepareCertificate(
      {
        scope: 'job',
        accountId: 'acc1',
        from: '2026-09-02',
        to: '2026-09-02',
        jobId: 'job1',
      },
      OFFICE,
    );

    expect(created[0]).toMatchObject({
      brandId: '0000000000000000000000b1',
      accountAddress: 'Level 2, 40 Darcy Road, Westmead 2145',
      poNumber: '79901234/56',
      collectedAt: new Date('2026-09-02T05:25:00.000Z'),
    });
  });

  /*
   * Matt, 16 Nov: "2 different types of recycling certificates: m² & kg / kg
   * only" — chosen on the customer since 24 Nov.
   */
  it('is m² and kg for an m²-and-kg customer whose every pickup has an m²', async () => {
    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

    expect(created[0]).toMatchObject({ certificateType: 'm2-and-kg', areaM2: 2400 });
  });

  it('is kg only — with no m² stored — for a customer who chose kg only', async () => {
    certificateType = 'kg-only';

    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

    expect(created[0]).toMatchObject({
      certificateType: 'kg-only',
      areaM2: null,
      kgDiverted: 4250,
    });
  });

  it('is kg only for an m²-and-kg customer when one pickup had no m² — a hook bin, say', async () => {
    // Three pickups, two with an m² — the 2,400 m² would not be true of the kilograms.
    figures = { ...figures, areaJobs: 2 };

    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

    expect(created[0]).toMatchObject({
      certificateType: 'kg-only',
      areaM2: null,
      kgDiverted: 4250,
    });
  });

  it('is kg only for one hook-bin pickup on its own, never "m²: Not supplied"', async () => {
    figures = { ...figures, jobs: 1, areaM2: null, areaJobs: 0, weightKg: 1240 };

    await reportService.prepareCertificate(
      { scope: 'job', accountId: 'acc1', from: '2026-09-02', to: '2026-09-02', jobId: 'job1' },
      OFFICE,
    );

    expect(created[0]).toMatchObject({
      certificateType: 'kg-only',
      areaM2: null,
      kgDiverted: 1240,
    });
  });

  /* Matt, 6 Nov: the freight item decides the brand — so the JOBS' brand is the certificate's. */
  it('is issued under the brand its pickups were collected under, not the customer’s (6 Nov)', async () => {
    figures = { ...figures, brandIds: ['0000000000000000000000b3'] };

    await reportService.prepareCertificate(
      { scope: 'job', accountId: 'acc1', from: '2026-09-02', to: '2026-09-02', jobId: 'job1' },
      OFFICE,
    );

    expect(created[0]?.brandId).toBe('0000000000000000000000b3');
  });

  it('refuses one certificate over pickups collected under two brands', async () => {
    figures = { ...figures, brandIds: ['0000000000000000000000b1', '0000000000000000000000b3'] };

    await expect(
      reportService.prepareCertificate(
        { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('more than one brand'),
    });
    expect(created).toHaveLength(0);
  });

  /*
   * ⚠️ A certificate claiming nothing was diverted is worse than no
   * certificate — and it almost always means the tip-off is unreconciled.
   */
  it('refuses to certify when no weight has been recorded', async () => {
    figures = { ...figures, jobs: 3, areaM2: 2400, weightKg: 0 };

    await expect(
      reportService.prepareCertificate(
        { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(created).toHaveLength(0);
  });

  it('refuses when there are no completed pickups at all', async () => {
    figures = { ...figures, jobs: 0, areaM2: null, weightKg: 0, siteName: null };

    await expect(
      reportService.prepareCertificate(
        { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  /*
   * ⚠️ Matt, 31:04 — a fixed-price builder's POs carry no square metres. The
   * certificate is still valid; the auditable figure is the tonnage. A zero
   * would claim they installed no plasterboard — so it is a kg-only one (24 Nov).
   */
  it('issues a valid certificate with no area at all', async () => {
    figures = {
      jobs: 2,
      areaM2: null,
      areaJobs: 0,
      weightKg: 3100,
      siteName: null,
      brandIds: [],
    };

    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

    expect(created[0]?.areaM2).toBeNull();
    expect(created[0]?.kgDiverted).toBe(3100);
    expect(created[0]?.certificateType).toBe('kg-only');
  });

  /*
   * ⚠️ Two certificates for one pickup would let the same tonnage be claimed
   * twice in two different Green Star submissions.
   */
  it('refuses a second certificate for the same job', async () => {
    certificateExists = true;

    await expect(
      reportService.prepareCertificate(
        {
          scope: 'job',
          accountId: 'acc1',
          from: '2026-09-01',
          to: '2026-09-30',
          jobId: 'job1',
        },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(created).toHaveLength(0);
  });

  it('always creates a draft, never an issued one', async () => {
    await reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

    // Draft first, so somebody can notice an unreconciled tip-off before the
    // figures freeze.
    expect(created[0]).not.toHaveProperty('state');
  });

  it('refuses a backwards period', async () => {
    await expect(
      reportService.prepareCertificate(
        { scope: 'account', accountId: 'acc1', from: '2026-09-30', to: '2026-09-01' },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('issuing freezes it', () => {
  /*
   * Matt, 31:04 — certificates go to a different team from invoices. Sending a
   * sustainability document to accounts payable is how it gets ignored.
   */
  it('sends it to the certificate address, not the accounts one', async () => {
    await reportService.issueCertificate('cert1', OFFICE);

    expect(issued[0]?.issuedTo).toBe('sustainability@clarendon.com.au');
  });

  /* Matt, 2 Nov — certificate delivery options. */
  it('emails every address on the list, one email each, and records them all', async () => {
    certificateEmails = ['esg@clarendon.com.au', 'pm@clarendon.com.au'];

    await reportService.issueCertificate('cert1', OFFICE);

    expect(issued[0]?.issuedTo).toBe('esg@clarendon.com.au, pm@clarendon.com.au');
    expect(sentEmails.map((email) => email.to)).toEqual([
      'esg@clarendon.com.au',
      'pm@clarendon.com.au',
    ]);
  });

  it('emails nobody for a PORTAL-ONLY customer, but still produces the PDF', async () => {
    certificateDelivery = 'portal';
    storedPdfKey = null;

    await reportService.issueCertificate('cert1', OFFICE);

    expect(issued[0]?.issuedTo).toBeNull();
    expect(sentEmails).toHaveLength(0);
    expect(storagePuts).toHaveLength(1);
  });

  it('emails nobody when the customer does not receive certificates — even issued by hand', async () => {
    receivesCertificates = false;

    await reportService.issueCertificate('cert1', OFFICE);

    expect(issued[0]?.issuedTo).toBeNull();
    expect(sentEmails).toHaveLength(0);
  });

  /*
   * ⚠️ An issued certificate is a document somebody has put into a Green Star
   * pack. Changing its figures afterwards leaves that copy disagreeing with
   * ours.
   */
  it('refuses to re-issue one', async () => {
    storedCertificate = certificate({ state: 'issued', issuedAt: '2026-09-15T00:00:00.000Z' });

    await expect(reportService.issueCertificate('cert1', OFFICE)).rejects.toMatchObject({
      status: 409,
    });

    expect(issued).toHaveLength(0);
  });

  it('refuses when somebody issued it mid-flow', async () => {
    issueMatches = false;

    await expect(reportService.issueCertificate('cert1', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('404s one that does not exist', async () => {
    storedCertificate = null;

    await expect(reportService.issueCertificate('cert1', OFFICE)).rejects.toMatchObject({
      status: 404,
    });
  });

  /*
   * 7 Dec, found in QA: drafted while the customer was shown m² and kg, then
   * switched to m² only. Issuing it would send kg they are no longer shown.
   */
  it('refuses a draft that counts kg a customer switched to m² only no longer sees', async () => {
    captureMode = 'area-only';
    // Under the m²-only rule only one per-kg job of the three still counts.
    figures = { ...figures, jobs: 1, weightKg: 500 };

    await expect(reportService.issueCertificate('cert1', OFFICE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('now shown square metres only') as unknown,
    });
    expect(weightsShown.at(-1)).toBe('per-kg');
    expect(issued).toHaveLength(0);
  });

  it('still issues an m²-only customer’s draft that counts only per-kg jobs', async () => {
    captureMode = 'area-only';
    // The draft (3 jobs, 4250 kg) is exactly what the per-kg rule gives.

    await reportService.issueCertificate('cert1', OFFICE);

    expect(issued).toHaveLength(1);
  });
});

/**
 * M9.5 — what the document itself carries.
 *
 * These are the fields that make a certificate checkable by somebody who does
 * not work here: the docket the load was tipped against, the site as an
 * assessor would recognise it, and the statement that the tonnage was weighed
 * rather than worked out.
 */
describe('the frozen audit trail', () => {
  it('freezes the pickup, the site address and the docket onto the draft', async () => {
    await reportService.prepareCertificate(
      { scope: 'job', accountId: 'acc1', from: '2026-09-02', to: '2026-09-02', jobId: 'job1' },
      OFFICE,
    );

    expect(created[0]).toMatchObject({
      jobNumber: 10_482,
      siteAddress: '42 Wattle St, Riverstone',
      collectedOn: '2026-09-02',
      docketNumber: 'WB-884213',
      weightBasis: 'weighed',
      weighingMethod: 'crane-scale',
    });
  });

  /*
   * The bug this pins: `jobNumber` was hard-coded to null on every certificate
   * ever created, so the portal printed "Pickup #—" on all of them.
   */
  it('never writes a null pickup number when the job has one', async () => {
    await reportService.prepareCertificate(
      { scope: 'job', accountId: 'acc1', from: '2026-09-02', to: '2026-09-02', jobId: 'job1' },
      OFFICE,
    );

    expect(created[0]?.jobNumber).not.toBeNull();
  });

  it('still prepares one where the run carries no docket', async () => {
    jobContext = {
      jobNumber: 10_482,
      siteName: 'Lot 214',
      siteAddress: '42 Wattle St, Riverstone',
      collectedOn: '2026-09-02',
      docketNumber: null,
      tippedOffAt: null,
    };

    await reportService.prepareCertificate(
      { scope: 'job', accountId: 'acc1', from: '2026-09-02', to: '2026-09-02', jobId: 'job1' },
      OFFICE,
    );

    // A missing docket costs the certificate one line, never the certificate.
    expect(created).toHaveLength(1);
    expect(created[0]?.docketNumber).toBeNull();
  });
});

/**
 * Issuing is what puts the document in front of the customer.
 *
 * The PDF is rendered for REAL in these tests — `pdf-lib` draws it and the
 * bytes are stored — so a layout change that throws on a null area or an
 * unusual figure fails here rather than on a builder's submission.
 */
describe('issuing delivers the document', () => {
  it('renders the PDF, stores it and emails the certificate address', async () => {
    storedPdfKey = null; // Nothing rendered yet — issuing is what produces it.
    storedCertificate = certificate({ issuedTo: 'sustainability@clarendon.com.au' });

    await reportService.issueCertificate('cert1', OFFICE);

    expect(storagePuts).toHaveLength(1);
    expect(recordedPdfs[0]).toMatchObject({ id: 'cert1' });
    expect(sentEmails[0]).toMatchObject({
      to: 'sustainability@clarendon.com.au',
      attachments: 1,
    });
  });

  /*
   * Matt, 31:04 — certificates go to a different team from invoices. With no
   * address on the account the document waits in the portal; it must never
   * fall back to accounts payable, which is where it goes to be ignored.
   */
  it('issues without emailing when the account has no certificate address', async () => {
    certificateEmails = [];

    await reportService.issueCertificate('cert1', OFFICE);

    expect(issued).toHaveLength(1);
    expect(sentEmails).toHaveLength(0);
  });

  /*
   * ⚠️ The transition is already written and the office has been told about
   * it. Storage being unavailable cannot be allowed to undo that.
   */
  it('still issues and still writes when the render fails outright', async () => {
    storedPdfKey = null;
    storageFails = true;
    storedCertificate = certificate({ issuedTo: 'sustainability@clarendon.com.au' });

    await expect(reportService.issueCertificate('cert1', OFFICE)).resolves.toBeTruthy();

    expect(issued).toHaveLength(1);

    /*
     * The email still goes, carrying no attachment — the covering text adapts
     * and the portal link still works. Silence would leave the customer
     * knowing nothing about a certificate that has in fact been issued.
     */
    expect(sentEmails[0]).toMatchObject({ attachments: 0 });
  });

  /*
   * ⚠️ The fixed-price builder's case (Matt, 31:04): their purchase orders
   * carry no area at all. The document must still render — it prints "Not
   * supplied" rather than a zero, which would claim they installed no
   * plasterboard — and this is the input that would throw if it did not.
   */
  it('renders a certificate for a job with no recorded area', async () => {
    storedPdfKey = null;
    storedCertificate = certificate({
      areaM2: null,
      issuedTo: 'sustainability@clarendon.com.au',
    });

    await reportService.issueCertificate('cert1', OFFICE);

    expect(storagePuts).toHaveLength(1);
    expect(sentEmails[0]).toMatchObject({ attachments: 1 });
  });

  it('refuses to resend one that was never issued', async () => {
    storedCertificate = certificate({ state: 'draft' });

    await expect(reportService.resendCertificate('cert1', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  /*
   * A resend must put the SAME file in front of the customer. Rendering a new
   * one would defeat the freeze the document itself claims.
   */
  it('resends the stored document rather than rendering a new one', async () => {
    storedCertificate = certificate({
      state: 'issued',
      issuedTo: 'sustainability@clarendon.com.au',
    });

    await reportService.resendCertificate('cert1', OFFICE);

    expect(storagePuts).toHaveLength(0);
    expect(sentEmails).toHaveLength(1);
  });

  /*
   * A resend is usually asked for BECAUSE the address changed — sending it to
   * the one it was issued to would send it where it already went.
   */
  it('resends to the customer’s addresses now, not the ones it was issued to', async () => {
    storedCertificate = certificate({ state: 'issued', issuedTo: 'old@clarendon.com.au' });
    certificateEmails = ['new@clarendon.com.au', 'esg@clarendon.com.au'];

    const result = await reportService.resendCertificate('cert1', OFFICE);

    expect(sentEmails.map((email) => email.to)).toEqual([
      'new@clarendon.com.au',
      'esg@clarendon.com.au',
    ]);
    expect(result.sentTo).toBe('new@clarendon.com.au, esg@clarendon.com.au');
  });
});

/** The download link, and who is allowed one. */
describe('downloading the PDF', () => {
  it('mints a short-lived link for an issued certificate', async () => {
    storedCertificate = certificate({ state: 'issued' });

    const result = await reportService.certificatePdfUrl('cert1', OFFICE);

    expect(result.url).toContain('signed');
  });

  /*
   * A draft's figures are still allowed to move. Handing somebody a document
   * drawn from them would produce a certificate that disagrees with the one
   * eventually issued.
   */
  it('refuses a draft', async () => {
    storedCertificate = certificate({ state: 'draft' });

    await expect(reportService.certificatePdfUrl('cert1', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  /*
   * Issued while storage was down: the figures are frozen and valid, so the
   * first download renders the missing document rather than refusing it.
   */
  it('renders on demand when an issued certificate has no stored PDF', async () => {
    storedCertificate = certificate({ state: 'issued' });
    storedPdfKey = null;

    const result = await reportService.certificatePdfUrl('cert1', OFFICE);

    expect(storagePuts).toHaveLength(1);
    expect(result.url).toContain('signed');
  });

  it('404s a certificate belonging to another customer', async () => {
    storedCertificate = null;

    await expect(reportService.certificatePdfUrl('cert1', CUSTOMER)).rejects.toMatchObject({
      status: 404,
    });
  });
});

/**
 * The automatic path (M9.5), fired by a driver's tip-off.
 *
 * ⚠️ The rule it must never break: it cannot throw. It runs on the back of a
 * reconciliation that is already written, and a driver at a weighbridge must
 * not see a failure because a certificate could not be drafted.
 */
describe('automatic drafts from a tip-off', () => {
  it('prepares one draft per eligible job on the run', async () => {
    certifiableJobs = [
      { jobId: 'job1', accountId: 'acc1', completedOn: '2026-09-02' },
      { jobId: 'job2', accountId: 'acc1', completedOn: '2026-09-02' },
    ];

    const result = await reportService.autoPrepareForRun('run1');

    expect(result.prepared).toBe(2);
    expect(created).toHaveLength(2);
    // Job-scoped and bounded to the collection day, not to a month.
    expect(created[0]).toMatchObject({ scope: 'job', periodFrom: '2026-09-02' });
  });

  it('prepares nothing when no stop was crane-weighed', async () => {
    certifiableJobs = [];

    const result = await reportService.autoPrepareForRun('run1');

    expect(result.prepared).toBe(0);
    expect(created).toHaveLength(0);
  });

  /*
   * One bad stop must not cost the others theirs — the loop catches per job.
   */
  it('skips a job that cannot be certified and keeps going', async () => {
    certifiableJobs = [
      { jobId: 'job1', accountId: 'acc1', completedOn: '2026-09-02' },
      { jobId: 'job2', accountId: 'acc1', completedOn: '2026-09-02' },
    ];
    certificateExists = true; // Every one of them already has a certificate.

    const result = await reportService.autoPrepareForRun('run1');

    expect(result.prepared).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('never throws when the lookup itself fails', async () => {
    certifiableJobsThrows = true;

    await expect(reportService.autoPrepareForRun('run1')).resolves.toEqual({
      prepared: 0,
      issued: 0,
    });
  });

  /*
   * Matt, 21 Oct: *"That should be sent automatically, but only to certain
   * customers."*
   */
  it('issues and emails each certificate straight away for a customer who receives them', async () => {
    certifiableJobs = [{ jobId: 'job1', accountId: 'acc1', completedOn: '2026-09-02' }];
    // What the stand-in repository reads back once it is issued.
    storedCertificate = certificate({ issuedTo: 'sustainability@clarendon.com.au' });

    const result = await reportService.autoPrepareForRun('run1');

    expect(result).toEqual({ prepared: 1, issued: 1 });
    expect(issued).toEqual([
      { id: 'cert1', issuedTo: 'sustainability@clarendon.com.au', by: 'PlastaGo' },
    ]);
    expect(sentEmails.map((email) => email.to)).toEqual(['sustainability@clarendon.com.au']);
  });

  it('does nothing for a customer who does not receive certificates — not even a draft', async () => {
    receivesCertificates = false;
    certifiableJobs = [{ jobId: 'job1', accountId: 'acc1', completedOn: '2026-09-02' }];

    const result = await reportService.autoPrepareForRun('run1');

    expect(result).toEqual({ prepared: 0, issued: 0 });
    expect(created).toHaveLength(0);
    expect(sentEmails).toHaveLength(0);
  });
});

describe('certificate numbers — CERT-<year>-<nnnn> (30 Nov)', () => {
  const prepare = () =>
    reportService.prepareCertificate(
      { scope: 'account', accountId: 'acc1', from: '2026-09-01', to: '2026-09-30' },
      OFFICE,
    );

  it('drops "PG" and pads the count to four digits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T02:00:00.000Z'));
    try {
      await prepare();
    } finally {
      vi.useRealTimers();
    }

    expect(created[0]?.reference).toBe('CERT-2026-0041');
  });

  it('numbers in Sydney’s year — the morning of 1 January is the new year', async () => {
    // 31 Dec 14:00 UTC is 1 Jan 01:00 in Sydney (AEDT, UTC+11).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T14:00:00.000Z'));
    try {
      await prepare();
    } finally {
      vi.useRealTimers();
    }

    expect(yearsAsked).toEqual([2027]);
    expect(created[0]?.reference).toBe('CERT-2027-0041');
  });

  it('takes the next number when another certificate took this one at the same moment', async () => {
    nextNumbers = [42, 43];
    createClashes = ['reference'];

    const certificate = await prepare();

    expect(certificate.id).toBe('cert1');
    expect(created).toHaveLength(1);
    expect(created[0]?.reference).toMatch(/-0043$/);
  });

  it('explains — rather than retrying — when the job was certified at the same moment', async () => {
    createClashes = ['job'];

    await expect(prepare()).rejects.toMatchObject({
      status: 409,
      message: 'That job already has a certificate',
    });
    expect(yearsAsked).toHaveLength(1);
    expect(created).toHaveLength(0);
  });

  it('gives up with a clear message after three clashes in a row', async () => {
    createClashes = ['reference', 'reference', 'reference'];

    await expect(prepare()).rejects.toMatchObject({
      status: 409,
      message: 'Another certificate was being numbered at the same moment. Please try again.',
    });
    expect(yearsAsked).toHaveLength(3);
  });
});
