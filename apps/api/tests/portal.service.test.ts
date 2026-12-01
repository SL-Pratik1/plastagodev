import type { PortalBookingDraft, Role } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FREIGHT } from './helpers/fake-freight-items.js';

/**
 * The customer portal (M5).
 *
 * ── What is actually under test ───────────────────────────────────────────
 * Isolation, and the two rules that hang off it. A builder must never see
 * another builder's work — that would expose what a competitor pays. And a site
 * supervisor must never RECEIVE a price, not merely be prevented from
 * displaying one (M1.5).
 *
 * The third theme is M5.4's editability rule: a booking is the customer's until
 * it reaches a run sheet, and after that it belongs to the operation.
 */

interface CertifyCall {
  jobId: string;
  jobReady: boolean;
  truckAccessible: boolean;
  freeOfContaminants: boolean;
  certifiedByName: string;
}

let scopesSeen: Array<{ accountId: string; bookedByUserId: string | null }> = [];
let pricingSeen: boolean[] = [];
let certified: CertifyCall[] = [];
let changeRequests: Array<{ jobId: string; kind: string; requestedDate: string | null }> = [];
let jobDrafts: Array<Record<string, unknown>> = [];
let edits: Array<Record<string, unknown>> = [];
/** The scope every "may this caller touch this pickup?" read was handed. */
let forEditScopes: Array<{ accountId: string; bookedByUserId: string | null }> = [];
/** What reached the job's comment path from the portal. */
let postedComments: Array<{
  id: string;
  draft: { body: string; visibility: string };
  caller: { userId: string; name: string; accountId: string | null };
}> = [];

/** What the booking path was asked to enforce (the 4th `create` argument). */
let createOptions: unknown[] = [];
/** Jobs `jobService.reprice` was asked to re-price, and on which card. */
let repriced: Array<{ jobId: string; rateCardId: string }> = [];
/** Whether the pricing engine says this pickup is charged per m². */
let quoteAreaPriced = true;
/** Whether it is charged per kg (16 Nov) — the edit then needs a kg (1 Dec). */
let quoteWeightPriced = false;
/** What reached the job's timeline (1 Dec). */
let timeline: Array<{ jobId: string; label: string; actor: string; detail?: string | null }> = [];
/** The job as it stood before an edit — what decides whether to re-price. */
let pricedBefore = {
  expectedAreaM2: 900 as number | null,
  expectedWeightKg: null as number | null,
  bagCount: 2,
  freightItemId: FREIGHT.bagged as string,
};

/** What the repository reports back. Set per test. */
let jobEditable = true;
let jobStatus = 'booked';
let jobFound = true;
let editApplied = true;
let urgencyApplied = true;
let hasOpenRequest = false;
/** Recovered kg this month, as the repository sums it. */
let monthWeightKg = 4250;

const ACCOUNT = {
  id: 'acc0000000000000000000a1',
  name: 'Clarendon Homes',
  code: 'CLA001',
  rateCardId: '6a000000000000000000c1d0',
  // The fake PlastaGo brand (2 Nov) — its prefix is what the scope carries.
  brandId: '0000000000000000000000b1',
  accountType: 'builder' as const,
  captureMode: 'area-and-weight' as 'area-and-weight' | 'area-only',
  poPolicy: 'required-before-invoice' as 'required-before-invoice' | 'not-required',
  status: 'active' as 'active' | 'inactive',
};

// Matt, 21 Oct — the scope asks whether this admin must sign the terms first.
vi.mock('../src/domains/freight-items/freight-item.repository.js', async () => {
  const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
  return { freightItemRepository: createFakeFreightItemRepository().repository };
});
vi.mock('../src/domains/terms/terms.service.js', () => ({
  termsService: { pendingFor: () => Promise.resolve(false) },
}));

vi.mock('../src/domains/portal/portal.repository.js', () => ({
  portalRepository: {
    listJobs: (
      _query: unknown,
      scope: { accountId: string; bookedByUserId: string | null },
      canSeePricing: boolean,
    ) => {
      scopesSeen.push(scope);
      pricingSeen.push(canSeePricing);
      return Promise.resolve({
        data: [],
        meta: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      });
    },
    findJob: (
      _id: string,
      scope: { accountId: string; bookedByUserId: string | null },
      canSeePricing: boolean,
    ) => {
      scopesSeen.push(scope);
      pricingSeen.push(canSeePricing);
      return Promise.resolve(
        jobFound
          ? {
              id: 'job1',
              jobNumber: 61_400,
              status: jobStatus,
              totalIncGst: canSeePricing ? '386.93' : null,
              editable: jobEditable,
            }
          : null,
      );
    },
    dashboardCounts: (scope: { accountId: string; bookedByUserId: string | null }) => {
      scopesSeen.push(scope);
      return Promise.resolve({
        openJobs: 3,
        atRiskJobs: 1,
        completedThisMonth: 8,
        areaThisMonthM2: 6400,
        weightThisMonthKg: monthWeightKg,
        awaitingReadiness: 2,
        nextPickup: null,
      });
    },
    outstandingInvoices: () => Promise.resolve({ count: 2, totalIncGst: '773.86' }),
    findJobForEdit: (_id: string, scope: { accountId: string; bookedByUserId: string | null }) => {
      forEditScopes.push(scope);
      return Promise.resolve(
        jobFound
          ? {
              id: 'job1',
              jobNumber: 61_400,
              status: jobStatus,
              editable: jobEditable,
              runId: null,
              readyDate: '2026-10-12',
              serviceLevel: 'standard',
              poNumber: 'PO-88213',
              notes: '',
            }
          : null,
      );
    },
    editJob: (_id: string, _scope: unknown, input: Record<string, unknown>) => {
      if (!editApplied) return Promise.resolve(false);
      edits.push(input);
      return Promise.resolve(true);
    },
    setUrgency: () => Promise.resolve(urgencyApplied),
    certify: (input: CertifyCall) => {
      certified.push(input);
      return Promise.resolve();
    },
    requestChange: (input: { jobId: string; kind: string; requestedDate: string | null }) => {
      changeRequests.push(input);
      return Promise.resolve('req1');
    },
    hasOpenChangeRequest: () => Promise.resolve(hasOpenRequest),
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: { findById: () => Promise.resolve({ ...ACCOUNT }) },
}));

/* An edit reads the job's priced inputs, and asks the pricing engine whether it is per m². */
vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: {
    appendEvent: (event: {
      jobId: string;
      label: string;
      actor: string;
      detail?: string | null;
    }) => {
      timeline.push(event);
      return Promise.resolve();
    },
  },
  pricingInputsFor: (id: string) =>
    Promise.resolve({
      id,
      jobNumber: 61_400,
      zoneId: '000000000000000000000001',
      readyDate: '2026-10-12',
      totalExGst: '364.00',
      ...pricedBefore,
    }),
}));

vi.mock('../src/domains/settings/pricing.service.js', () => ({
  pricingService: {
    quote: () => Promise.resolve({ areaPriced: quoteAreaPriced, weightPriced: quoteWeightPriced }),
  },
}));

/*
 * `requestChange` and `setUrgency` now tell the office — the whole point of
 * both, and neither did before. Stubbed here so the unit tests do not reach
 * the notification repository; the notifications themselves are covered
 * against the running API.
 */
vi.mock('../src/domains/notifications/notification.service.js', () => ({
  notificationService: {
    notifyOffice: vi.fn(async () => []),
    notifyJobAudience: vi.fn(async () => []),
  },
}));

/* The customer's brand — whose prefix their invoices print (2 Nov). */
vi.mock('../src/domains/brands/brand.repository.js', async () => {
  const { createFakeBrandRepository } = await import('./helpers/fake-brands.js');
  return { brandRepository: createFakeBrandRepository().repository };
});

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    /* M2.4a — a one-field read now, not a slice of the settings tree. */
    slaBusinessDays: () => Promise.resolve(5),
    fixedPriceZoneIds: () => Promise.resolve(['000000000000000000000002']),
    // Where a booking is charged per kg (16 Nov) — nowhere, in these tests.
    kgPricedZoneIds: () => Promise.resolve([]),
  },
}));

vi.mock('../src/domains/jobs/job.service.js', () => ({
  jobService: {
    create: (
      draft: Record<string, unknown>,
      _caller: unknown,
      _source: unknown,
      options: unknown,
    ) => {
      jobDrafts.push(draft);
      createOptions.push(options);
      return Promise.resolve({ id: 'job1', jobNumber: 61_400 });
    },
    reprice: (jobId: string, rateCardId: string) => {
      repriced.push({ jobId, rateCardId });
      return Promise.resolve({ jobNumber: 61_400, previous: '364.00', next: '380.00' });
    },
    preview: (draft: Record<string, unknown>) => {
      jobDrafts.push(draft);
      return Promise.resolve({ subtotalExGst: '351.75', totalIncGst: '386.93' });
    },
    addComment: (
      id: string,
      draft: { body: string; visibility: string },
      caller: { userId: string; name: string; accountId: string | null },
    ) => {
      postedComments.push({ id, draft, caller });
      return Promise.resolve({
        id: 'cmt0000000000000000000001',
        body: draft.body,
        author: caller.name,
        at: '2026-09-24T01:00:00.000Z',
        visibility: draft.visibility,
        deliveredAt: null,
        fromDriver: false,
        fromCustomer: true,
      });
    },
  },
}));

const { portalService } = await import('../src/domains/portal/portal.service.js');

const ADMIN = {
  userId: 'usr0000000000000000000c1',
  name: 'Angela Fitzgerald',
  roles: ['customer-administrator'] as Role[],
  accountId: ACCOUNT.id,
};

const SUPERVISOR = {
  userId: 'usr0000000000000000000s1',
  name: 'Dave Nguyen',
  roles: ['customer-site-supervisor'] as Role[],
  accountId: ACCOUNT.id,
};

const CERTIFICATION = {
  jobReady: true as const,
  truckAccessible: true as const,
  freeOfContaminants: true as const,
};

function draft(overrides: Partial<PortalBookingDraft> = {}): PortalBookingDraft {
  return {
    siteName: 'Lot 214 Allambie Circuit',
    lotNumber: '214',
    addressLine: '46 Allambie Circuit',
    placeId: 'kellyville',
    builderName: 'GJ Gardner',
    // M2.12 — no purchase order behind these fixtures. Covered on its own in
    // `jobs.purchase-order.test.ts`.
    purchaseOrderId: null,
    accessNotes: '',
    gateHours: '',
    inductionRequired: false,
    craneAvailable: false,
    siteContactName: '',
    siteContactMobile: '',
    siteContactEmail: '',
    readyDate: '2026-10-05',
    expectedAreaM2: 823.41,
    bagCount: 0,
    serviceLevel: 'standard',
    poNumber: 'PO-88213',
    notes: '',
    certification: CERTIFICATION,
    ...overrides,
  };
}

beforeEach(() => {
  scopesSeen = [];
  pricingSeen = [];
  certified = [];
  changeRequests = [];
  jobDrafts = [];
  edits = [];
  forEditScopes = [];
  postedComments = [];
  jobEditable = true;
  jobStatus = 'booked';
  jobFound = true;
  editApplied = true;
  urgencyApplied = true;
  hasOpenRequest = false;
  monthWeightKg = 4250;
  ACCOUNT.poPolicy = 'required-before-invoice';
  ACCOUNT.captureMode = 'area-and-weight';
  ACCOUNT.status = 'active';
  createOptions = [];
  repriced = [];
  quoteAreaPriced = true;
  quoteWeightPriced = false;
  timeline = [];
  pricedBefore = {
    expectedAreaM2: 900,
    expectedWeightKg: null,
    bagCount: 2,
    freightItemId: FREIGHT.bagged,
  };
});

describe('a customer sees their own account and nothing else', () => {
  it('scopes an administrator to the whole account', async () => {
    await portalService.jobs({ page: 1, pageSize: 20 }, ADMIN);

    expect(scopesSeen[0]).toEqual({ accountId: ACCOUNT.id, bookedByUserId: null });
  });

  /*
   * Matt, 18:15: *"site supervisors can submit their jobs and be able to see
   * the jobs they've submitted."* This replaces the site-list scoping of M1.5,
   * which went with the sites.
   */
  it('scopes a site supervisor to the jobs they raised', async () => {
    await portalService.jobs({ page: 1, pageSize: 20 }, SUPERVISOR);

    expect(scopesSeen[0]).toEqual({
      accountId: ACCOUNT.id,
      bookedByUserId: SUPERVISOR.userId,
    });
  });

  it('gives a supervisor who is also an administrator the wider view', async () => {
    await portalService.jobs(
      { page: 1, pageSize: 20 },
      { ...SUPERVISOR, roles: ['customer-site-supervisor', 'customer-administrator'] },
    );

    expect(scopesSeen[0]?.bookedByUserId).toBeNull();
  });

  /* A customer-role session with no account is broken, not permissive. */
  it('refuses a session not linked to an account', async () => {
    await expect(
      portalService.jobs({ page: 1, pageSize: 20 }, { ...ADMIN, accountId: null }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a suspended account with something a human can act on', async () => {
    ACCOUNT.status = 'inactive';

    await expect(portalService.dashboard(ADMIN)).rejects.toMatchObject({ status: 403 });
  });

  it('404s a job outside the scope rather than 403', async () => {
    jobFound = false;

    // A 403 would confirm another customer's job exists.
    await expect(portalService.job('a'.repeat(24), ADMIN)).rejects.toMatchObject({ status: 404 });
  });
});

describe('a site supervisor never receives a price (M1.5)', () => {
  /*
   * ⚠️ Nulled by the SERVER, not hidden in the UI. A role check in the browser
   * still ships the figure into the network tab and any cached response.
   */
  it('asks the repository to withhold pricing for a supervisor', async () => {
    await portalService.jobs({ page: 1, pageSize: 20 }, SUPERVISOR);

    expect(pricingSeen[0]).toBe(false);
  });

  it('allows pricing for an administrator', async () => {
    await portalService.jobs({ page: 1, pageSize: 20 }, ADMIN);

    expect(pricingSeen[0]).toBe(true);
  });

  it('refuses a quote outright for a supervisor', async () => {
    await expect(portalService.quote(draft(), SUPERVISOR)).rejects.toMatchObject({ status: 403 });

    // And never reached the pricing engine at all.
    expect(jobDrafts).toHaveLength(0);
  });

  it('gives an administrator the quote', async () => {
    await expect(portalService.quote(draft(), ADMIN)).resolves.toMatchObject({
      totalIncGst: '386.93',
    });
  });

  it('shows outstanding money to an administrator only', async () => {
    const forAdmin = await portalService.dashboard(ADMIN);
    const forSupervisor = await portalService.dashboard(SUPERVISOR);

    expect(forAdmin.outstandingInvoiceTotalIncGst).toBe('773.86');
    // Null, not zero — zero would read as "nothing outstanding".
    expect(forSupervisor.outstandingInvoiceTotalIncGst).toBeNull();
    expect(forSupervisor.outstandingInvoiceCount).toBeNull();
  });
});

describe('booking (M5.1)', () => {
  it('books against the session’s account, never a supplied one', async () => {
    await portalService.book(draft(), SUPERVISOR);

    // The account is absent from the form BY DESIGN — a free-text account name
    // is exactly why leads arrive disguised as jobs.
    expect(jobDrafts[0]?.accountId).toBe(ACCOUNT.id);
  });

  it('files the three certifications against the job', async () => {
    await portalService.book(draft(), SUPERVISOR);

    expect(certified[0]).toMatchObject({
      jobId: 'job1',
      jobReady: true,
      truckAccessible: true,
      freeOfContaminants: true,
      certifiedByName: 'Dave Nguyen',
    });
  });

  /*
   * M2.10 — asked while the builder is filling in the form, not three weeks
   * later when the invoice will not go out.
   */
  it('refuses to book without a PO where the account requires one', async () => {
    await expect(portalService.book(draft({ poNumber: '  ' }), ADMIN)).rejects.toMatchObject({
      status: 422,
    });
  });

  it('books without a PO where the account does not require one', async () => {
    ACCOUNT.poPolicy = 'not-required';

    await expect(portalService.book(draft({ poNumber: '' }), ADMIN)).resolves.toBeDefined();
  });

  /*
   * Null reaches the booking path as "no area", never as zero. Whether the m²
   * was needed is decided there, on the customer's rate card — see below.
   */
  it('passes a booking with no area through to the booking path', async () => {
    await expect(
      portalService.book(draft({ expectedAreaM2: null }), SUPERVISOR),
    ).resolves.toBeDefined();
  });

  /* Matt, 21 Oct: exact m² from everyone not on a fixed price. */
  it('asks the booking path to hold the m² rule', async () => {
    await portalService.book(draft(), ADMIN);

    expect(createOptions[0]).toEqual({ requireArea: true });
  });

  /* Matt, 21 Oct: *"They're named whatever the address is."* */
  it('names the pickup from its lot and street, whatever the browser sent', async () => {
    await portalService.book(
      draft({ siteName: 'Something typed', lotNumber: '214', addressLine: '12 Smith Street' }),
      ADMIN,
    );

    expect(jobDrafts[0]?.siteName).toBe('Lot 214, 12 Smith Street');
  });

  it('uses the street alone when there is no lot', async () => {
    await portalService.book(draft({ lotNumber: '', addressLine: '12 Smith Street' }), ADMIN);

    expect(jobDrafts[0]?.siteName).toBe('12 Smith Street');
  });

  /* The crane box is gone, so bags decide bagged or hand load. */
  it('books bags as bagged and no bags as hand load, crane or not', async () => {
    await portalService.book(draft({ bagCount: 3, craneAvailable: false }), ADMIN);
    await portalService.book(draft({ bagCount: 0, craneAvailable: true }), ADMIN);

    expect(jobDrafts[0]?.freightItemId).toBe(FREIGHT.bagged);
    expect(jobDrafts[1]?.freightItemId).toBe(FREIGHT.handLoad);
  });

  it('refuses a half-completed certification', async () => {
    await expect(
      portalService.book(
        draft({
          certification: { ...CERTIFICATION, truckAccessible: false as unknown as true },
        }),
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });

    expect(certified).toHaveLength(0);
  });
});

/**
 * A ready date the customer cannot have meant.
 *
 * The office paths have refused these since `assertPlausibleReadyDate` was
 * written; the portal did not call it, so a customer could book — or edit — a
 * pickup ready in 2020 or 2099 and the API took both. `targetDate` is derived
 * from this date, so the SLA clock inherited the mistyped year: the job either
 * sat permanently at the top of every at-risk list, or below the fold forever.
 */
describe('a ready date that cannot be meant (M5.1, M5.4)', () => {
  it('refuses a booking dated years in the past', async () => {
    await expect(
      portalService.book({ ...draft(), readyDate: '2020-01-01' }, SUPERVISOR),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a booking dated decades ahead', async () => {
    await expect(
      portalService.book({ ...draft(), readyDate: '2099-12-31' }, SUPERVISOR),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('names the field, so the form can point at the control', async () => {
    await expect(
      portalService.book({ ...draft(), readyDate: '2099-12-31' }, SUPERVISOR),
    ).rejects.toMatchObject({ issues: [{ path: 'readyDate' }] });
  });

  it('refuses the same date on an edit, which moves the SLA clock too', async () => {
    await expect(
      portalService.editJob(
        'job1',
        {
          readyDate: '2020-01-01',
          expectedAreaM2: 900,
          bagCount: 2,
          serviceLevel: 'standard',
          poNumber: 'PO-88213',
          notes: '',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  /* Back-dating inside the window stays allowed — see `isPlausibleReadyDate`. */
  it('still allows a date a few days back, which is ordinary', async () => {
    const recent = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);

    await expect(
      portalService.book({ ...draft(), readyDate: recent }, SUPERVISOR),
    ).resolves.toBeDefined();
  });
});

describe('changing a booking (M5.4)', () => {
  it('edits a job that has not reached a run sheet', async () => {
    await portalService.editJob(
      'job1',
      {
        readyDate: '2026-10-12',
        expectedAreaM2: 900,
        bagCount: 2,
        serviceLevel: 'standard',
        poNumber: 'PO-88213',
        notes: '',
      },
      ADMIN,
    );

    expect(edits[0]).toMatchObject({ readyDate: '2026-10-12', expectedAreaM2: 900 });
  });

  it('restarts the SLA clock from the new ready date', async () => {
    await portalService.editJob(
      'job1',
      {
        // A Monday.
        readyDate: '2026-10-05',
        expectedAreaM2: 900,
        bagCount: 0,
        serviceLevel: 'standard',
        poNumber: '',
        notes: '',
      },
      ADMIN,
    );

    // Five BUSINESS days — the following Monday, not the Saturday.
    expect(edits[0]?.targetDate).toBe('2026-10-12');
  });

  /*
   * The client's own rule. After allocation the driver has it and the day is
   * planned around it — a silent edit would change work somebody is holding.
   */
  it('refuses a direct edit once the job is allocated', async () => {
    jobEditable = false;

    await expect(
      portalService.editJob(
        'job1',
        {
          readyDate: '2026-10-12',
          expectedAreaM2: 900,
          bagCount: 0,
          serviceLevel: 'standard',
          poNumber: '',
          notes: '',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('refuses when the allocator claims it mid-edit', async () => {
    editApplied = false;

    await expect(
      portalService.editJob(
        'job1',
        {
          readyDate: '2026-10-12',
          expectedAreaM2: 900,
          bagCount: 0,
          serviceLevel: 'standard',
          poNumber: '',
          notes: '',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  /* Found by us: the invoice copies the job's lines, so a new m² must re-price. */
  it('re-prices the job when the m² changes', async () => {
    await portalService.editJob(
      'job1',
      {
        readyDate: '2026-10-12',
        expectedAreaM2: 972.62,
        bagCount: 2,
        serviceLevel: 'standard',
        poNumber: 'PO-88213',
        notes: '',
      },
      ADMIN,
    );

    expect(edits[0]).toMatchObject({ expectedAreaM2: 972.62 });
    expect(repriced).toEqual([{ jobId: 'job1', rateCardId: '6a000000000000000000c1d0' }]);
  });

  it('leaves the price alone when nothing that prices the job changed', async () => {
    await portalService.editJob(
      'job1',
      {
        readyDate: '2026-10-12',
        expectedAreaM2: 900,
        bagCount: 2,
        serviceLevel: 'urgent',
        poNumber: 'PO-88213',
        notes: 'Ring Dave first',
      },
      ADMIN,
    );

    expect(repriced).toHaveLength(0);
  });

  it('refuses to clear the m² on a pickup charged per m²', async () => {
    await expect(
      portalService.editJob(
        'job1',
        {
          readyDate: '2026-10-12',
          expectedAreaM2: null,
          bagCount: 2,
          serviceLevel: 'standard',
          poNumber: 'PO-88213',
          notes: '',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'expectedAreaM2' }] });

    expect(edits).toHaveLength(0);
  });

  it('accepts no m² on a fixed-price pickup', async () => {
    quoteAreaPriced = false;
    pricedBefore.expectedAreaM2 = null;

    await portalService.editJob(
      'job1',
      {
        readyDate: '2026-10-12',
        expectedAreaM2: null,
        bagCount: 2,
        serviceLevel: 'standard',
        poNumber: 'PO-88213',
        notes: '',
      },
      ADMIN,
    );

    expect(edits[0]).toMatchObject({ expectedAreaM2: null });
  });

  it('switches a pickup to hand load when its bags go to zero, and re-prices it', async () => {
    await portalService.editJob(
      'job1',
      {
        readyDate: '2026-10-12',
        expectedAreaM2: 900,
        bagCount: 0,
        serviceLevel: 'standard',
        poNumber: 'PO-88213',
        notes: '',
      },
      ADMIN,
    );

    expect(edits[0]).toMatchObject({ freightItemId: FREIGHT.handLoad, bagCount: 0 });
    expect(repriced).toHaveLength(1);
  });

  it('never changes a hook bin — or any item the office chose — from the portal', async () => {
    pricedBefore.freightItemId = FREIGHT.hookBin10;

    await portalService.editJob(
      'job1',
      {
        readyDate: '2026-10-12',
        expectedAreaM2: 900,
        bagCount: 0,
        serviceLevel: 'standard',
        poNumber: 'PO-88213',
        notes: '',
      },
      ADMIN,
    );

    expect(edits[0]).toMatchObject({ freightItemId: FREIGHT.hookBin10 });
  });

  it('routes a reschedule to the office as a request', async () => {
    await portalService.requestChange(
      'job1',
      { kind: 'reschedule', requestedDate: '2026-10-20', note: 'Plasterer running late' },
      ADMIN,
    );

    expect(changeRequests[0]).toMatchObject({
      kind: 'reschedule',
      requestedDate: '2026-10-20',
    });
  });

  it('refuses a reschedule with no date', async () => {
    await expect(
      portalService.requestChange(
        'job1',
        { kind: 'reschedule', requestedDate: null, note: 'Move it' },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('does not carry a date onto a cancellation request', async () => {
    await portalService.requestChange(
      'job1',
      { kind: 'cancel', requestedDate: '2026-10-20', note: 'Builder pulled the job' },
      ADMIN,
    );

    expect(changeRequests[0]?.requestedDate).toBeNull();
  });

  /* A second identical ask makes the queue longer, not the office faster. */
  it('refuses a second open request on the same job', async () => {
    hasOpenRequest = true;

    await expect(
      portalService.requestChange('job1', { kind: 'other', requestedDate: null, note: 'x' }, ADMIN),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe('readiness (M5.2)', () => {
  it('records a re-confirmation as a new record', async () => {
    await portalService.certifyReadiness('job1', CERTIFICATION, ADMIN);

    // Append-only: "what did they promise, and when" is the question an invoice
    // dispute asks, and an editable record cannot answer it.
    expect(certified).toHaveLength(1);
    expect(certified[0]?.certifiedByName).toBe('Angela Fitzgerald');
  });

  it('refuses to certify a finished pickup', async () => {
    jobStatus = 'completed';

    await expect(
      portalService.certifyReadiness('job1', CERTIFICATION, ADMIN),
    ).rejects.toMatchObject({ status: 409 });
  });
});

/*
 * M2.11 — the customer replies to the office on a pickup. Before this the
 * portal could only show the office's messages, and only once one existed.
 */
describe('replying to the office (M2.11)', () => {
  it('lands an administrator’s reply on the customer thread', async () => {
    const message = await portalService.postMessage('job1', { body: 'Gate code is 2291' }, ADMIN);

    expect(postedComments).toHaveLength(1);
    expect(postedComments[0]?.draft).toEqual({ body: 'Gate code is 2291', visibility: 'customer' });
    // Signed by the session, on the session's own account.
    expect(postedComments[0]?.caller).toMatchObject({
      userId: ADMIN.userId,
      name: 'Angela Fitzgerald',
      accountId: ACCOUNT.id,
    });
    expect(message).toMatchObject({ fromCustomer: true, mine: true, author: 'Angela Fitzgerald' });
  });

  it('lets a site supervisor reply — scoped to the pickups they booked', async () => {
    await portalService.postMessage('job1', { body: 'Board is stacked' }, SUPERVISOR);

    expect(forEditScopes[0]).toEqual({ accountId: ACCOUNT.id, bookedByUserId: SUPERVISOR.userId });
    expect(postedComments).toHaveLength(1);
  });

  // The same answer as reading it: a 403 would confirm the pickup exists.
  it('404s a pickup outside the caller’s scope, and posts nothing', async () => {
    jobFound = false;

    await expect(
      portalService.postMessage('job1', { body: 'Hello?' }, SUPERVISOR),
    ).rejects.toMatchObject({ status: 404 });
    expect(postedComments).toHaveLength(0);
  });

  it('refuses an account that is not active', async () => {
    ACCOUNT.status = 'inactive';

    await expect(
      portalService.postMessage('job1', { body: 'Hello?' }, ADMIN),
    ).rejects.toMatchObject({ status: 403 });
    expect(postedComments).toHaveLength(0);
  });

  // "Why was this one futile?" is asked after the fact.
  it('allows a reply on a finished pickup', async () => {
    jobStatus = 'futile';

    await expect(
      portalService.postMessage('job1', { body: 'Why was this futile?' }, ADMIN),
    ).resolves.toMatchObject({ fromCustomer: true });
  });
});

describe('the dashboard (M5.7)', () => {
  it('reports tonnes for an account that records weight', async () => {
    const dashboard = await portalService.dashboard(ADMIN);

    // 4,250 kg → 4.3 t.
    expect(dashboard.tonnesThisMonth).toBe(4.3);
  });

  /*
   * 30 Nov live check: one 795 kg pickup showed as 800 kg on the dashboard
   * (0.8 t × 1000) beside a certificate that said 795 kg.
   */
  it('reports the exact kg beside the rounded tonnes', async () => {
    monthWeightKg = 795;

    const dashboard = await portalService.dashboard(ADMIN);

    expect(dashboard.weightThisMonthKg).toBe(795);
    expect(dashboard.tonnesThisMonth).toBe(0.8);
  });

  /*
   * ⚠️ Null on an m²-only account, not zero. A zero would read as "we recovered
   * nothing this month" to a customer who never buys weight capture (M2.3).
   */
  it('reports null tonnes for an m²-only account', async () => {
    ACCOUNT.captureMode = 'area-only';

    const dashboard = await portalService.dashboard(ADMIN);

    expect(dashboard.tonnesThisMonth).toBeNull();
    expect(dashboard.weightThisMonthKg).toBeNull();
    expect(dashboard.areaThisMonthM2).toBe(6400);
  });

  it('surfaces the unconfirmed-readiness count', async () => {
    // M8.3 — the direct attack on futile pickups.
    const dashboard = await portalService.dashboard(ADMIN);

    expect(dashboard.awaitingReadinessConfirmation).toBe(2);
  });
});

describe('the scope call', () => {
  it('tells the UI a supervisor sees only their own jobs', async () => {
    const scope = await portalService.scope(SUPERVISOR);

    expect(scope.visibility).toBe('own-jobs');
    expect(scope.canSeePricing).toBe(false);
  });

  it('carries their brand’s invoice prefix so the customer can quote it back', async () => {
    const scope = await portalService.scope(ADMIN);

    // Matt, 7:07 — the customer quotes the same number when they pay. The
    // prefix is their BRAND's since 2 Nov; the fake PlastaGo prints "PGA".
    expect(scope.invoiceNumberPrefix).toBe('PGA');
    expect(scope.visibility).toBe('account');
  });

  /* No figures — so a supervisor gets it too, and their form skips the m². */
  it('tells a supervisor which zones are fixed price for their account', async () => {
    const scope = await portalService.scope(SUPERVISOR);

    expect(scope.fixedPriceZoneIds).toEqual(['000000000000000000000002']);
  });
});

/*
 * 1 Dec live QA — editing a per-kg pickup had no kg box, and nothing a
 * customer changed reached the job's timeline.
 */
describe('editing the kg, and the edit on the timeline (1 Dec)', () => {
  const edit = (overrides: Record<string, unknown> = {}) => ({
    readyDate: '2026-10-12',
    expectedAreaM2: 900 as number | null,
    bagCount: 2,
    serviceLevel: 'standard' as const,
    poNumber: 'PO-88213',
    notes: '',
    ...overrides,
  });

  it('saves the kg on a per-kg pickup and re-prices it', async () => {
    quoteAreaPriced = false;
    quoteWeightPriced = true;
    pricedBefore = { ...pricedBefore, expectedAreaM2: null, expectedWeightKg: 250 };

    await portalService.editJob(
      'job1',
      edit({ expectedAreaM2: null, expectedWeightKg: 300 }),
      ADMIN,
    );

    expect(edits[0]).toMatchObject({ expectedWeightKg: 300 });
    expect(repriced).toHaveLength(1);
  });

  it('refuses a per-kg edit with the kg taken out, naming the field', async () => {
    quoteAreaPriced = false;
    quoteWeightPriced = true;
    pricedBefore = { ...pricedBefore, expectedAreaM2: null, expectedWeightKg: 250 };

    await expect(
      portalService.editJob('job1', edit({ expectedAreaM2: null, expectedWeightKg: null }), ADMIN),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'expectedWeightKg' }] });
    expect(edits).toHaveLength(0);
  });

  it('keeps the stored kg when an older screen sends none', async () => {
    quoteAreaPriced = false;
    quoteWeightPriced = true;
    pricedBefore = { ...pricedBefore, expectedAreaM2: null, expectedWeightKg: 250 };

    await portalService.editJob('job1', edit({ expectedAreaM2: null }), ADMIN);

    expect(edits[0]).not.toHaveProperty('expectedWeightKg');
    expect(repriced).toHaveLength(0);
  });

  it('says on the timeline who changed what', async () => {
    await portalService.editJob(
      'job1',
      edit({ readyDate: '2026-10-14', bagCount: 3, notes: 'Gate code 2291' }),
      ADMIN,
    );

    expect(timeline).toEqual([
      expect.objectContaining({
        jobId: 'job1',
        label: 'Changed in the portal',
        actor: ADMIN.name,
        detail: 'Ready date 12 Oct 2026 → 14 Oct 2026 · Bags 2 → 3 · Notes changed',
      }),
    ]);
  });

  it('writes nothing when nothing changed', async () => {
    await portalService.editJob('job1', edit(), ADMIN);

    expect(timeline).toHaveLength(0);
  });

  it('puts marking urgent on the timeline too', async () => {
    await portalService.setUrgency('job1', true, ADMIN);

    expect(timeline[0]).toMatchObject({ label: 'Changed in the portal', detail: 'Marked urgent' });
  });
});
