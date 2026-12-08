import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOutbound,
  makeFakeNotificationRepository,
  recordingProviders,
  sentMessages,
  staffContacts,
} from './helpers/fake-outbound.js';
import {
  JobAreaUpdateSchema,
  JobDraftSchema,
  JobQuantityUpdateSchema,
  type JobDraft,
  type Role,
} from '@plastago/shared';
import { createFakeJobRepository } from './helpers/fake-jobs.js';
import { ZONE, createFakeSettingsRepository } from './helpers/fake-settings.js';
import { FREIGHT } from './helpers/fake-freight-items.js';

/**
 * Job rules (M2).
 *
 * These test the four things a repository cannot: who sees which jobs, how a
 * booking form becomes a priced job, which state changes are refused, and what
 * the office is told when a cancel races a completion.
 */

let repo: ReturnType<typeof createFakeJobRepository>;
let settings: ReturnType<typeof createFakeSettingsRepository>;

/** A stand-in for the accounts repository — jobs only ever reads one account. */
const account = {
  id: 'acc0000000000000000000a1',
  name: 'Clarendon Homes',
  brandId: 'plastago' as const,
  rateCardId: '6a000000000000000000c1d0' as const,
  status: 'active' as 'active' | 'inactive',
  riskAssessmentRequired: true,
  // Matt, 7 Dec — the job copies the customer's; see `jobs.unlisted-suburb.test.ts`.
  inductionRequired: false,
};

let accountScope: { accountId: string | null } | null = null;
let accountFound = true;

// GETTERS, not values: `vi.mock` factories hoist above every import, so the
// fakes do not exist yet when these run.
/** "Set m²" (23 Oct) — the job's stored state, and the m² written to it. */
let areaState = {
  status: 'booked' as string,
  invoiceStatus: 'not-invoiced' as string,
  expectedAreaM2: null as number | null,
  freightItemId: FREIGHT.bagged as string,
  itemQuantity: 1,
  rateCardId: '6a000000000000000000c1d0' as string | null,
};
const areaWrites: Array<{ jobId: string; expectedAreaM2: number }> = [];
/** "Change quantity" (6 Nov) — the quantities written. */
const quantityWrites: Array<{ jobId: string; itemQuantity: number }> = [];
/** What `pricingInputsFor` reads back — null skips the price check before a quantity change. */
let pricingInputs: null | {
  id: string;
  jobNumber: number;
  zoneId: string;
  expectedAreaM2: number | null;
  bagCount: number;
  freightItemId: string;
  itemQuantity: number;
  readyDate: string;
  totalExGst: string;
} = null;

/** The fake freight items, reachable so a test can move one to another brand (6 Nov). */
const freightStore = vi.hoisted(() => ({
  items: null as null | Map<string, Record<string, unknown>>,
}));
vi.mock('../src/domains/freight-items/freight-item.repository.js', async () => {
  const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
  const fake = createFakeFreightItemRepository();
  freightStore.items = fake.items as unknown as Map<string, Record<string, unknown>>;
  return { freightItemRepository: fake.repository };
});
// The public link's token lives in Mongo; here it is the job id (16 Nov).
vi.mock('../src/domains/photo-links/photo-link.service.js', () => ({
  photoLinkService: {
    urlForJob: (jobId: string) => Promise.resolve(`https://erp.example.test/photos/tok-${jobId}`),
    sampleUrl: () => 'https://erp.example.test/photos/sample',
  },
}));

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  get jobRepository() {
    return repo.repository;
  },
  areaStateOf: () => Promise.resolve({ ...areaState }),
  setExpectedArea: (jobId: string, expectedAreaM2: number) => {
    areaWrites.push({ jobId, expectedAreaM2 });
    return Promise.resolve(areaState.invoiceStatus === 'not-invoiced');
  },
  pricingInputsFor: () => Promise.resolve(pricingInputs),
  setItemQuantity: (jobId: string, itemQuantity: number) => {
    quantityWrites.push({ jobId, itemQuantity });
    return Promise.resolve(areaState.invoiceStatus === 'not-invoiced');
  },
  writeQuotedCharges: (jobId: string, lines: ReadonlyArray<{ code: string; amount: string }>) => {
    quotedCharges.push({ jobId, lines });
    return Promise.resolve();
  },
}));

/** Runs the service asked to check for completion. */
const closedRuns: string[] = [];

vi.mock('../src/domains/dispatch/run.repository.js', () => ({
  runRepository: {
    closeIfFinished: (runId: string) => {
      closedRuns.push(runId);
      return Promise.resolve(false);
    },
  },
}));

/** What the quote persisted as the job's own charge lines. See below. */
const quotedCharges: Array<{
  jobId: string;
  lines: ReadonlyArray<{ code: string; amount: string }>;
}> = [];

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return settings.repository;
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: (id: string, scope: { accountId: string | null }) => {
      accountScope = scope;
      return Promise.resolve(accountFound ? { ...account, id } : null);
    },
  },
}));

vi.mock('../src/domains/places/place.service.js', () => ({
  placeService: {
    require: (placeId: string) => {
      if (placeId === 'perth') {
        return Promise.reject(
          Object.assign(new Error('not serviced'), { status: 422, code: 'VALIDATION_FAILED' }),
        );
      }
      return Promise.resolve({
        id: placeId,
        suburb: 'Kellyville',
        postcode: '2155',
        state: 'NSW',
        zoneId: ZONE.sydney,
        zoneLabel: 'Sydney',
        latitude: -33.7118,
        longitude: 150.9542,
        label: 'Kellyville NSW 2155',
      });
    },
  },
}));

/*
 * M8.1 / M8.2 — booking a job, moving it and completing it now message the site
 * contact, and every send is logged. Faked like every other repository: the
 * real one would buffer a write against a MongoDB that is not there.
 */
vi.mock('../src/domains/notifications/notification.repository.js', () => ({
  notificationRepository: makeFakeNotificationRepository(),
}));

/**
 * Google, as a recording double (I3).
 *
 * ⚠️ Nothing in this file may reach the real geocoder. These tests run on every
 * commit and each lookup is BILLED, so a suite that quietly spends money is a
 * suite somebody eventually turns off. The default is `null` — no answer —
 * which is also the honest default in an environment with no key.
 */
const maps = {
  geocode: vi.fn().mockResolvedValue(null),
  optimiseStopOrder: vi.fn().mockResolvedValue(null),
};

vi.mock('../src/integrations/maps.js', async (importOriginal) => {
  // `isPrecise` is real policy, not a collaborator — faking it would leave the
  // rule that decides which pins are good enough untested.
  const actual = await importOriginal<typeof import('../src/integrations/maps.js')>();
  return { ...actual, getMapsProvider: () => ({ name: 'test', ...maps }) };
});

/**
 * Out of area, as a stand-in (25 Nov). The rule itself — circles, nearest
 * edge, road km — is pinned in `out-of-area.test.ts`; here it is only what the
 * estimate does with the answer. Inside by default, so nothing else changes.
 */
let outOfAreaAnswer:
  | { kind: 'inside' }
  | { kind: 'outside'; zoneId: string; zoneLabel: string; km: number }
  | { kind: 'unknown'; zoneId: string; zoneLabel: string } = { kind: 'inside' };
const outOfAreaAsked: Array<{ latitude: number; longitude: number }> = [];
vi.mock('../src/domains/jobs/out-of-area.js', () => ({
  outOfAreaFor: (point: { latitude: number; longitude: number }) => {
    outOfAreaAsked.push(point);
    return Promise.resolve(outOfAreaAnswer);
  },
}));

/** A completed job held for its m² is invoiced once it is set — see `setArea`. */
const autoInvoiced: string[] = [];
vi.mock('../src/domains/invoices/invoice.service.js', () => ({
  invoiceService: {
    invoiceCompletedJob: (jobId: string) => {
      autoInvoiced.push(jobId);
      return Promise.resolve({ held: [], invoiced: [104_200], sent: [104_200] });
    },
  },
}));

const { jobService, forgetOutOfAreaEstimates } = await import(
  '../src/domains/jobs/job.service.js'
);
const { notificationService } =
  await import('../src/domains/notifications/notification.service.js');
const { setMessagingProvidersForTests } = await import('../src/integrations/messaging.js');
const { fitsOneSms } = await import('../src/integrations/notice-messages.js');

const OFFICE = {
  userId: 'usr0000000000000000000f1',
  name: 'Renee Boyle',
  roles: ['operations'] as Role[],
  accountId: null,
};

const CUSTOMER_ADMIN = {
  userId: 'usr0000000000000000000c1',
  name: 'Alex Tran',
  roles: ['customer-administrator'] as Role[],
  accountId: account.id,
};

const SUPERVISOR = {
  userId: 'usr0000000000000000000s1',
  name: 'Sam Doyle',
  roles: ['customer-site-supervisor'] as Role[],
  accountId: account.id,
};

function draft(overrides: Partial<JobDraft> = {}): JobDraft {
  return {
    accountId: account.id,
    siteName: 'Lot 214 (#46) Allambie Circuit',
    lotNumber: '214',
    addressLine: '46 Allambie Circuit',
    placeId: 'kellyville',
    builderName: 'GJ Gardner',
    // M2.12 — no purchase order behind these fixtures. Covered on its own in
    // `jobs.purchase-order.test.ts`.
    purchaseOrderId: null,
    accessNotes: 'Enter from the west side',
    gateHours: '7am-3pm',
    inductionRequired: false,
    craneAvailable: true,
    siteContactName: 'Dave',
    siteContactMobile: '0400111222',
    siteContactEmail: 'dave@builder.com.au',
    poNumber: 'PO-88213',
    // A Monday, so the business-day arithmetic below is easy to read.
    readyDate: '2026-03-02',
    serviceLevel: 'standard',
    freightItemId: FREIGHT.handLoad,
    itemQuantity: 1,
    expectedAreaM2: 823.41,
    bagCount: 0,
    notes: '',
    ...overrides,
  };
}

beforeEach(() => {
  clearOutbound();
  setMessagingProvidersForTests(recordingProviders());
  quotedCharges.length = 0;
  closedRuns.length = 0;
  repo = createFakeJobRepository();
  settings = createFakeSettingsRepository();
  accountScope = null;
  accountFound = true;
  account.status = 'active';

  // Call counts are asserted on ("was Google reached at all?"), so they cannot
  // carry over between tests.
  maps.geocode.mockClear().mockResolvedValue(null);
  maps.optimiseStopOrder.mockClear().mockResolvedValue(null);
  // Out of area is "inside" unless a test says otherwise — see the mock.
  outOfAreaAnswer = { kind: 'inside' };
  outOfAreaAsked.length = 0;
  forgetOutOfAreaEstimates();
});

/*
 * ── Scoping ────────────────────────────────────────────────────────────────
 * Three boundaries, and the supervisor one is the important one: until sites
 * were removed a supervisor was scoped by their assigned sites (M1.5). With no
 * site records the boundary is "the jobs I raised" — Matt, 18:15.
 */
/**
 * M8.1 — the booking notice.
 *
 * ⚠️ What this suite can assert is the SAFE path: this repository double returns
 * a job with no site contact, so nothing can be sent. That is the case worth
 * pinning here — a job the office booked over the phone for a site whose
 * foreman is not on file must still book, and must not raise anything to send.
 * The message itself is covered against a job that HAS a contact in
 * `driver.service.test.ts` and `users.service.test.ts`.
 */
describe('booking notices (M8.1)', () => {
  it('books the job even when there is nobody to tell', async () => {
    const created = await jobService.create(draft(), OFFICE);

    expect(created.id).toBeTruthy();
    expect(sentMessages).toHaveLength(0);
  });
});

describe('who sees which jobs', () => {
  it('does not scope the office at all', async () => {
    await jobService.list({ page: 1, pageSize: 20 }, OFFICE);

    expect(repo.calls.lastScope).toEqual({
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
  });

  it('scopes a customer administrator to their account', async () => {
    await jobService.list({ page: 1, pageSize: 20 }, CUSTOMER_ADMIN);

    expect(repo.calls.lastScope).toEqual({
      accountId: account.id,
      bookedByUserId: null,
      driverId: null,
    });
  });

  it('scopes a site supervisor to the jobs they raised', async () => {
    await jobService.list({ page: 1, pageSize: 20 }, SUPERVISOR);

    expect(repo.calls.lastScope).toEqual({
      accountId: account.id,
      bookedByUserId: SUPERVISOR.userId,
      driverId: null,
    });
  });

  it('gives a supervisor who is also an administrator the wider scope', async () => {
    await jobService.list(
      { page: 1, pageSize: 20 },
      { ...SUPERVISOR, roles: ['customer-site-supervisor', 'customer-administrator'] },
    );

    expect(repo.calls.lastScope?.bookedByUserId).toBeNull();
  });

  it('fails closed when a customer session carries no account', async () => {
    // A broken session must read as "none of them", never "all of them".
    await jobService.list({ page: 1, pageSize: 20 }, { ...CUSTOMER_ADMIN, accountId: null });

    expect(repo.calls.lastScope?.accountId).toBe('000000000000000000000000');
  });

  it('404s an out-of-scope job rather than 403', async () => {
    // A 403 confirms the job exists, which is what a caller probing for another
    // account's work wants to know.
    await expect(jobService.get('a'.repeat(24), CUSTOMER_ADMIN)).rejects.toMatchObject({
      status: 404,
    });
  });
});

const SYDNEY_PIN = { latitude: -33.87, longitude: 151.21, radiusKm: 60 };

describe('the estimate, out of area (25 Nov)', () => {
  beforeEach(async () => {
    // Out of area needs at least one zone with an area.
    await settings.repository.setZonePin(ZONE.sydney, SYDNEY_PIN);
    await settings.repository.createAdditionalService({
      code: 'out-of-area',
      label: 'Out of area',
      kind: 'fixed',
      value: '2.00',
      requiresApproval: false,
    });
  });

  it('adds nothing inside a zone', async () => {
    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toBeNull();
    expect(preview.subtotalExGst).toBe('351.75');
  });

  it('puts the charge booking will add into the estimate, and the totals', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.sydney, zoneLabel: 'Sydney', km: 12 };

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toEqual({
      kind: 'outside',
      km: 12,
      zoneLabel: 'Sydney',
      amountExGst: '24.00',
    });
    expect(preview.lines.at(-1)).toEqual({
      code: 'out-of-area',
      // Word for word what booking puts on the job.
      description: 'Out of area — 12 km beyond Sydney',
      quantity: 12,
      unitRate: '2.00',
      amount: '24.00',
    });
    // 351.75 + 24.00 = 375.75; GST rounded once on the new subtotal.
    expect(preview.subtotalExGst).toBe('375.75');
    expect(preview.gst).toBe('37.58');
    expect(preview.totalIncGst).toBe('413.33');
  });

  it('prices it on the customer’s rate card when the card has its own price', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.sydney, zoneLabel: 'Sydney', km: 12 };
    await settings.repository.setCardServicePrices(account.rateCardId, [
      { additionalServiceId: 'out-of-area', value: '1.50' },
    ]);

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toMatchObject({ amountExGst: '18.00' });
    expect(preview.subtotalExGst).toBe('369.75');
  });

  it('says so, and adds nothing, when the road distance is unknown', async () => {
    outOfAreaAnswer = { kind: 'unknown', zoneId: ZONE.sydney, zoneLabel: 'Sydney' };

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toEqual({ kind: 'unknown', zoneLabel: 'Sydney' });
    expect(preview.subtotalExGst).toBe('351.75');
  });

  it('never fails the estimate when the charge is not set up', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.sydney, zoneLabel: 'Sydney', km: 12 };
    settings = createFakeSettingsRepository(); // no "out-of-area" charge
    await settings.repository.setZonePin(ZONE.sydney, SYDNEY_PIN);

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toBeNull();
    expect(preview.subtotalExGst).toBe('351.75');
  });

  it('adds nothing, and asks no map, once Out of area is switched off (27 Nov)', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.sydney, zoneLabel: 'Sydney', km: 12 };
    await settings.repository.setAdditionalServiceActive('out-of-area', false);

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toBeNull();
    expect(preview.lines.some((line) => line.code === 'out-of-area')).toBe(false);
    expect(preview.subtotalExGst).toBe('351.75');
    expect(outOfAreaAsked).toHaveLength(0);
  });

  it('uses the name it has today — a renamed Out of area reaches the estimate', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.sydney, zoneLabel: 'Sydney', km: 12 };
    await settings.repository.updateAdditionalService('out-of-area', {
      label: 'Distance charge',
      value: '2.00',
      requiresApproval: false,
    });

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.lines.at(-1)?.description).toBe('Distance charge — 12 km beyond Sydney');
  });

  it('looks up no street before one is typed — the suburb’s pin stands in', async () => {
    await jobService.preview(draft({ addressLine: 'quote' }), OFFICE);

    expect(maps.geocode).not.toHaveBeenCalled();
    expect(outOfAreaAsked[0]).toMatchObject({ latitude: -33.7118, longitude: 150.9542 });
  });

  it('looks nothing up while no zone has an area', async () => {
    settings = createFakeSettingsRepository(); // every zone unpinned

    const preview = await jobService.preview(draft(), OFFICE);

    expect(preview.outOfArea).toBeNull();
    expect(maps.geocode).not.toHaveBeenCalled();
    expect(outOfAreaAsked).toHaveLength(0);
  });

  it('asks once per street, not on every change of the m²', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.sydney, zoneLabel: 'Sydney', km: 12 };

    await jobService.preview(draft({ expectedAreaM2: 100 }), OFFICE);
    await jobService.preview(draft({ expectedAreaM2: 200 }), OFFICE);
    await jobService.preview(draft({ expectedAreaM2: 300 }), OFFICE);
    expect(outOfAreaAsked).toHaveLength(1);

    await jobService.preview(draft({ addressLine: '9 Other Street' }), OFFICE);
    expect(outOfAreaAsked).toHaveLength(2);
  });

  it('asks again after an unknown — Google may answer next time', async () => {
    outOfAreaAnswer = { kind: 'unknown', zoneId: ZONE.sydney, zoneLabel: 'Sydney' };

    await jobService.preview(draft(), OFFICE);
    await jobService.preview(draft(), OFFICE);

    expect(outOfAreaAsked).toHaveLength(2);
  });
});

describe('previewing a price', () => {
  it('prices Matt’s Domain job to the cent', async () => {
    const preview = await jobService.preview(draft(), OFFICE);

    // 823.41 m² × $0.16 = $131.75, plus the $220 Sydney service fee.
    expect(preview.subtotalExGst).toBe('351.75');
    expect(preview.totalIncGst).toBe('386.93');
  });

  it('treats a zero area as "nobody has told us yet", not as nothing', async () => {
    // The fixed-price builder's normal case — Matt, 31:04.
    const preview = await jobService.preview(draft({ expectedAreaM2: 0 }), OFFICE);

    expect(preview.lines).toHaveLength(1);
    expect(preview.subtotalExGst).toBe('220.00');
    expect(preview.caveat).toContain('purchase order');
  });

  it('resolves the account through the caller’s own scope', async () => {
    await jobService.preview(draft(), CUSTOMER_ADMIN);

    // A customer pasting another account's id must not price against it.
    expect(accountScope).toEqual({ accountId: account.id });
  });

  it('refuses a suburb PlastaGo does not service', async () => {
    await expect(jobService.preview(draft({ placeId: 'perth' }), OFFICE)).rejects.toMatchObject({
      status: 422,
    });
  });

  it('refuses an account it cannot find', async () => {
    accountFound = false;

    await expect(jobService.preview(draft(), OFFICE)).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'accountId' }],
    });
  });
});

/*
 * The booking form's item list (23 Nov) — which Single Rate items to leave
 * out. The rule itself is tested in `pricing.service.test.ts`; this is that it
 * asks about the right card, zone and date, as the caller.
 */
describe('the items a booking leaves out', () => {
  const query = { accountId: account.id, placeId: 'kellyville', readyDate: '2026-03-02' };

  it('reads the account’s card, the suburb’s zone and the ready date — through the caller’s scope', async () => {
    const result = await jobService.unofferedItems(query, CUSTOMER_ADMIN);

    expect(accountScope).toEqual({ accountId: account.id });
    expect(settings.calls.resolveRate.at(-1)).toEqual({
      rateCardId: account.rateCardId,
      zoneId: ZONE.sydney,
      onDate: '2026-03-02',
    });
    expect(Array.isArray(result.freightItemIds)).toBe(true);
  });

  it('refuses an account it cannot find', async () => {
    accountFound = false;

    await expect(jobService.unofferedItems(query, OFFICE)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a suburb PlastaGo does not service', async () => {
    await expect(
      jobService.unofferedItems({ ...query, placeId: 'perth' }, OFFICE),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('booking a job', () => {
  it('takes the next number from the sequence', async () => {
    const created = await jobService.create(draft(), OFFICE);

    // M1.4 — continues from TransVirtual, never restarts at 1.
    expect(created.jobNumber).toBe(61_300);
    expect(repo.calls.lastCreate?.jobNumber).toBe(61_300);
  });

  it('stores the price the preview would have shown', async () => {
    const preview = await jobService.preview(draft(), OFFICE);
    await jobService.create(draft(), OFFICE);

    // If these could disagree, the number quoted down the phone would not be
    // the number on the invoice.
    expect(repo.calls.lastCreate?.totalExGst).toBe(preview.subtotalExGst);
    expect(repo.calls.lastCreate?.gst).toBe(preview.gst);
  });

  /* M2.4a — five BUSINESS days, so a Monday lands on the following Monday. */
  it('sets the target date five business days out, skipping the weekend', async () => {
    await jobService.create(draft({ readyDate: '2026-03-02' }), OFFICE);
    expect(repo.calls.lastCreate?.targetDate).toBe('2026-03-09');
  });

  it('counts business days from a Thursday across two weekends', async () => {
    // Thu 5 Mar + 5 business days → Thu 12 Mar.
    await jobService.create(draft({ readyDate: '2026-03-05' }), OFFICE);
    expect(repo.calls.lastCreate?.targetDate).toBe('2026-03-12');
  });

  it('takes the address from the PICKED suburb, not from typed text', async () => {
    // The zone prices the job (M6.3) and the pin plots it. A caller that could
    // send either would be nominating its own rate.
    await jobService.create(draft(), OFFICE);

    expect(repo.calls.lastCreate?.suburb).toBe('Kellyville');
    expect(repo.calls.lastCreate?.postcode).toBe('2155');
    expect(repo.calls.lastCreate?.zoneId).toBe(ZONE.sydney);
    expect(repo.calls.lastCreate?.latitude).toBe(-33.7118);
  });

  it('freezes the account’s risk-assessment rule onto the job', async () => {
    await jobService.create(draft(), OFFICE);

    // M4.8b — a job audited next year must show the rule that applied when it
    // was booked, not today's.
    expect(repo.calls.lastCreate?.riskAssessmentRequired).toBe(true);
  });

  it('stores a zero area as null, because null is not zero', async () => {
    await jobService.create(draft({ expectedAreaM2: 0 }), OFFICE);
    expect(repo.calls.lastCreate?.expectedAreaM2).toBeNull();
  });

  it('writes the opening timeline event', async () => {
    await jobService.create(draft(), OFFICE);

    expect(repo.calls.events).toHaveLength(1);
    expect(repo.calls.events[0]).toMatchObject({ label: 'Job created', status: 'booked' });
  });

  it('records an office booking with no scoping user', async () => {
    await jobService.create(draft(), OFFICE);

    // A null is invisible to every site supervisor — the safe direction.
    expect(repo.calls.lastCreate?.bookedByUserId).toBeNull();
    expect(repo.calls.lastCreate?.bookedBySource).toBe('office');
    expect(repo.calls.lastCreate?.bookedByName).toBe('Renee Boyle');
  });

  it('records a portal booking against the supervisor who raised it', async () => {
    await jobService.create(draft(), SUPERVISOR);

    // This is what they will be scoped by when they come back to look at it.
    expect(repo.calls.lastCreate?.bookedByUserId).toBe(SUPERVISOR.userId);
    expect(repo.calls.lastCreate?.bookedBySource).toBe('portal');
    expect(repo.calls.events[0]?.detail).toBe('Booked in the customer portal');
  });

  /*
   * A call-up books as the OFFICE identity whatever door it came through, so it
   * names the door itself. Without that, a builder's call-up email and a
   * supervisor's portal call-up both read "Created in the admin console".
   */
  it('records the door a call-up says it came through', async () => {
    await jobService.create(draft(), OFFICE, 'call-up');

    expect(repo.calls.lastCreate?.bookedBySource).toBe('call-up');
    expect(repo.calls.events[0]?.detail).toBe('Booked from a call-up email');

    await jobService.create(draft(), OFFICE, 'portal');

    expect(repo.calls.lastCreate?.bookedBySource).toBe('portal');
    expect(repo.calls.events[1]?.detail).toBe('Booked in the customer portal');
  });

  it('says an office booking was made in the console', async () => {
    await jobService.create(draft(), OFFICE);

    expect(repo.calls.events[0]?.detail).toBe('Created in the admin console');
  });

  it('refuses to book against an inactive account', async () => {
    account.status = 'inactive';

    await expect(jobService.create(draft(), OFFICE)).rejects.toMatchObject({ status: 409 });
  });

  it('trims what the form sent', async () => {
    await jobService.create(draft({ siteName: '  Lot 9  ', poNumber: '  ' }), OFFICE);

    expect(repo.calls.lastCreate?.siteName).toBe('Lot 9');
    // An empty PO is null, not "", so "has no PO" is one thing to test for.
    expect(repo.calls.lastCreate?.poNumber).toBeNull();
  });
});

describe('cancelling', () => {
  it('cancels an open job with a structured reason', async () => {
    const id = repo.seed({ status: 'booked' });
    await jobService.cancel(id, 'access-blocked', 'Gate locked', OFFICE);

    expect(repo.statusOf(id)).toBe('cancelled');
    expect(repo.calls.cancels[0]).toMatchObject({ reason: 'access-blocked', note: 'Gate locked' });
  });

  it('writes a timeline event carrying the note', async () => {
    const id = repo.seed({ status: 'booked' });
    await jobService.cancel(id, 'customer-request', 'Called to postpone', OFFICE);

    expect(repo.calls.events[0]).toMatchObject({
      label: 'Job cancelled',
      status: 'cancelled',
      detail: 'Called to postpone',
    });
  });

  /*
   * Completed work is a historical record: the truck went, the customer was
   * served, and the tonnage is on a diversion certificate. Cancelling that does
   * not undo any of it — it just makes the record wrong.
   */
  it('refuses to cancel a completed job', async () => {
    const id = repo.seed({ status: 'completed' });

    await expect(jobService.cancel(id, 'customer-request', '', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses to cancel an admin-complete job', async () => {
    const id = repo.seed({ status: 'admin-complete' });

    await expect(jobService.cancel(id, 'customer-request', '', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses a second cancel rather than overwriting the first reason', async () => {
    const id = repo.seed({ status: 'cancelled' });

    await expect(jobService.cancel(id, 'access-blocked', '', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  /*
   * Between the read and the write a driver could have completed the job on
   * their phone. The guarded update matches nothing, and we say so rather than
   * silently cancelling finished work.
   */
  it('reports a conflict when the job moves underneath the cancel', async () => {
    const id = repo.seed({ status: 'booked' });
    repo.failNextCancel();

    await expect(jobService.cancel(id, 'access-blocked', '', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('lets a customer administrator cancel their own booking', async () => {
    const id = repo.seed({ status: 'booked' });
    await expect(
      jobService.cancel(id, 'customer-request', '', CUSTOMER_ADMIN),
    ).resolves.toBeUndefined();
  });

  it('refuses a site supervisor', async () => {
    // They raise pickups; cancelling one the site is waiting on is a decision
    // for whoever runs the account.
    const id = repo.seed({ status: 'booked' });

    await expect(jobService.cancel(id, 'customer-request', '', SUPERVISOR)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('404s a job that is out of scope', async () => {
    await expect(
      jobService.cancel('f'.repeat(24), 'customer-request', '', CUSTOMER_ADMIN),
    ).rejects.toMatchObject({ status: 404 });
  });

  /*
   * ⚠️ Nobody was told. The site contact still held "pickup booked" and kept
   * the pile back; a driver with it on their run found out by opening it.
   */
  it('tells the site contact the pickup is cancelled', async () => {
    const id = repo.seed({ status: 'booked', siteContactEmail: 'foreman@site.com.au' });

    await jobService.cancel(id, 'customer-request', '', OFFICE);

    expect(sentMessages).toEqual([
      expect.objectContaining({ channel: 'email', to: 'foreman@site.com.au' }),
    ]);
    expect(sentMessages[0]?.subject).toContain('Pickup cancelled');
  });

  it('texts the driver when the job is on their run', async () => {
    staffContacts.set('drv0000000000000000000d1', {
      id: 'drv0000000000000000000d1',
      name: 'Troy Holm',
      email: 'troy@plastago.com.au',
      mobile: '0455112233',
    });
    const id = repo.seed({
      status: 'assigned',
      driverId: 'drv0000000000000000000d1',
      run: { id: 'run0000000000000000000r1', date: '2026-09-25' },
    });

    await jobService.cancel(id, 'customer-request', '', OFFICE);

    // A text even though an email is on file: a driver on the road reads texts.
    const text = sentMessages.find((message) => message.to === '0455112233');
    expect(text?.channel).toBe('sms');
    expect(text?.body).toContain('CANCELLED');
    expect(fitsOneSms(text?.body ?? '')).toBe(true);
  });

  it('texts no driver when the run has nobody on it yet', async () => {
    const id = repo.seed({
      status: 'booked',
      driverId: null,
      run: { id: 'run0000000000000000000r1', date: '2026-09-25' },
    });

    await jobService.cancel(id, 'customer-request', '', OFFICE);

    expect(sentMessages.filter((message) => message.channel === 'sms')).toHaveLength(0);
  });
});

/* Matt, 7 Dec: "editable recipients" — the supervisor changes after booking. */
describe('Edit site contact (8 Dec)', () => {
  const ALLOCATOR = { ...OFFICE, roles: ['allocator'] as Role[] };
  const contact = {
    siteContactName: '  Dave Smith ',
    siteContactMobile: '0412 345 678',
    siteContactEmail: 'dave@site.com.au',
  };

  it('stores the new contact, blanks as null, and records who it replaced', async () => {
    const id = repo.seed({ status: 'booked', siteContactEmail: 'old@site.com.au' });

    await jobService.setSiteContact(id, { ...contact, siteContactMobile: '' }, OFFICE);

    expect(repo.calls.siteContacts[0]).toMatchObject({
      id,
      siteContactName: 'Dave Smith',
      siteContactMobile: null,
      siteContactEmail: 'dave@site.com.au',
    });
    expect(repo.calls.events.at(-1)).toMatchObject({
      label: 'Site contact changed',
      actor: 'Renee Boyle',
      detail: 'old@site.com.au → Dave Smith · dave@site.com.au',
    });
  });

  it('sends the next pickup email to the new contact', async () => {
    const id = repo.seed({ status: 'booked', siteContactEmail: 'old@site.com.au' });

    await jobService.setSiteContact(id, contact, OFFICE);
    await jobService.reschedule(id, '2026-03-02', OFFICE);

    expect(sentMessages.map((message) => message.to)).toEqual(['dave@site.com.au']);
  });

  it('lets an allocator change it — it moves no money', async () => {
    const id = repo.seed({ status: 'assigned' });

    await jobService.setSiteContact(id, contact, ALLOCATOR);

    expect(repo.calls.siteContacts).toHaveLength(1);
  });

  it('refuses the customer roles — the office only', async () => {
    const id = repo.seed({ status: 'booked' });

    await expect(jobService.setSiteContact(id, contact, CUSTOMER_ADMIN)).rejects.toMatchObject({
      status: 403,
    });
    await expect(jobService.setSiteContact(id, contact, SUPERVISOR)).rejects.toMatchObject({
      status: 403,
    });
    expect(repo.calls.siteContacts).toHaveLength(0);
  });

  it('refuses a cancelled job, and still allows a completed one (charge emails go after)', async () => {
    const cancelled = repo.seed({ status: 'cancelled' });
    const completed = repo.seed({ status: 'completed' });

    await expect(jobService.setSiteContact(cancelled, contact, OFFICE)).rejects.toMatchObject({
      status: 409,
    });
    await jobService.setSiteContact(completed, contact, OFFICE);
    expect(repo.calls.siteContacts.map((call) => call.id)).toEqual([completed]);
  });

  it('answers 404 for a job that does not exist', async () => {
    await expect(
      jobService.setSiteContact('aaaaaaaaaaaaaaaaaaaaaaaa', contact, OFFICE),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('rescheduling', () => {
  it('restarts the SLA clock from the new ready date', async () => {
    const id = repo.seed({ status: 'booked' });
    await jobService.reschedule(id, '2026-03-02', OFFICE);

    expect(repo.calls.reschedules[0]).toMatchObject({
      readyDate: '2026-03-02',
      targetDate: '2026-03-09',
    });
  });

  it('refuses to reschedule finished work', async () => {
    const id = repo.seed({ status: 'completed' });

    await expect(jobService.reschedule(id, '2026-03-02', OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses a site supervisor', async () => {
    const id = repo.seed({ status: 'booked' });

    await expect(jobService.reschedule(id, '2026-03-02', SUPERVISOR)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('tells the site contact the new date', async () => {
    const id = repo.seed({ status: 'booked', siteContactEmail: 'foreman@site.com.au' });

    await jobService.reschedule(id, '2026-03-02', OFFICE);

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({ channel: 'email', to: 'foreman@site.com.au' });
    expect(sentMessages[0]?.subject).toContain('Pickup date changed');
    expect(sentMessages[0]?.body).toContain('2 Mar');
    expect(sentMessages[0]?.body).toContain('9 Mar');
  });

  /*
   * ⚠️ The date moved and the job stayed on its run — on a driver's sheet for
   * a day the site is not ready. It comes off now, and the driver is texted.
   */
  describe('a job on a run', () => {
    const DRIVER_ID = 'drv0000000000000000000d1';
    const RUN = { id: 'run0000000000000000000r1', date: '2026-09-25', name: 'Run 7 — North' };

    beforeEach(() => {
      staffContacts.set(DRIVER_ID, {
        id: DRIVER_ID,
        name: 'Troy Holm',
        email: null,
        mobile: '0455112233',
      });
    });

    it('takes it off the run, back to the jobs to plan', async () => {
      const id = repo.seed({ status: 'assigned', driverId: DRIVER_ID, run: RUN });

      await jobService.reschedule(id, '2026-09-30', OFFICE);

      expect(repo.calls.releases).toEqual([{ id, runId: RUN.id }]);
      expect(repo.runOf(id)).toBeNull();
      expect(repo.statusOf(id)).toBe('booked');
      expect(repo.calls.events.map((event) => event.label)).toEqual([
        'Ready date changed',
        'Taken off run',
      ]);
    });

    it('texts the driver not to collect it', async () => {
      const id = repo.seed({ status: 'assigned', driverId: DRIVER_ID, run: RUN });

      await jobService.reschedule(id, '2026-09-30', OFFICE);

      const text = sentMessages.find((message) => message.to === '0455112233');
      expect(text?.channel).toBe('sms');
      expect(text?.body).toContain('off your');
      expect(text?.body).toContain('Do not collect it');
      expect(fitsOneSms(text?.body ?? '')).toBe(true);
    });

    it('tells the planners — but not whoever moved it', async () => {
      const notifyOffice = vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue([]);
      const id = repo.seed({ status: 'assigned', driverId: DRIVER_ID, run: RUN });

      await jobService.reschedule(id, '2026-09-30', OFFICE);

      expect(notifyOffice).toHaveBeenCalledWith(
        expect.objectContaining({
          audience: 'planning',
          href: '/admin/dispatch',
          exceptUserId: OFFICE.userId,
          subjectKey: `job-off-run:${id}:${RUN.id}:2026-09-30`,
        }),
      );
    });

    /*
     * Matt, 21 Oct: *"if a job is on a run and it gets rescheduled, it needs
     * to obviously automatically be removed from the run."* Any date change —
     * earlier too — because the allocator has a gap to fill either way.
     */
    it('takes it off even when the new date is earlier than the run', async () => {
      const id = repo.seed({
        status: 'assigned',
        driverId: DRIVER_ID,
        run: { ...RUN, date: '2026-09-30' },
      });

      await jobService.reschedule(id, '2026-09-25', OFFICE);

      expect(repo.calls.releases).toEqual([{ id, runId: RUN.id }]);
      expect(repo.runOf(id)).toBeNull();
    });

    it('leaves it alone when the date did not actually change', async () => {
      const id = repo.seed({
        status: 'assigned',
        driverId: DRIVER_ID,
        readyDate: '2026-09-25',
        run: RUN,
      });

      await jobService.reschedule(id, '2026-09-25', OFFICE);

      expect(repo.calls.releases).toHaveLength(0);
      expect(sentMessages.filter((message) => message.channel === 'sms')).toHaveLength(0);
    });

    it('tells the allocator how many stops the run has left', async () => {
      const notifyOffice = vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue([]);
      repo.seed({ status: 'assigned', driverId: DRIVER_ID, run: RUN });
      const id = repo.seed({ status: 'assigned', driverId: DRIVER_ID, run: RUN });

      await jobService.reschedule(id, '2026-09-30', OFFICE);

      expect(notifyOffice).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining('rescheduled — taken off Run 7 — North') as string,
          body: expect.stringContaining('now has 1 stop.') as string,
        }),
      );
    });

    it('checks whether the run is now complete', async () => {
      const id = repo.seed({ status: 'assigned', driverId: DRIVER_ID, run: RUN });

      await jobService.reschedule(id, '2026-09-30', OFFICE);

      expect(closedRuns).toEqual([RUN.id]);
    });
  });
});

/*
 * "Unarrive" — Matt, 21 Oct: *"we're not going to charge a futile. We just
 * need to unarrive… just to stop that timer."*
 */
describe('unarriving a job', () => {
  const DRIVER_ID = 'drv0000000000000000000d1';
  const RUN = { id: 'run0000000000000000000r1', date: '2026-09-25', name: 'Run 7 — North' };

  it('takes an arrived job off its run, back to the jobs to place', async () => {
    const id = repo.seed({ status: 'arrived', driverId: DRIVER_ID, run: RUN });

    await jobService.unarrive(id, OFFICE);

    expect(repo.calls.releases).toEqual([{ id, runId: RUN.id }]);
    expect(repo.statusOf(id)).toBe('booked');
    expect(repo.calls.events.map((event) => event.label)).toEqual(['Unarrived']);
    expect(repo.calls.events[0]?.detail).toContain('no charge');
  });

  it('alerts the allocator, and checks whether the run is now complete', async () => {
    const notifyOffice = vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue([]);
    const id = repo.seed({ status: 'arrived', driverId: DRIVER_ID, run: RUN });

    await jobService.unarrive(id, OFFICE);

    expect(notifyOffice).toHaveBeenCalledWith(
      expect.objectContaining({ audience: 'planning', href: '/admin/dispatch' }),
    );
    expect(closedRuns).toEqual([RUN.id]);
  });

  it('refuses a job that is not marked arrived', async () => {
    const id = repo.seed({ status: 'in-transit', driverId: DRIVER_ID, run: RUN });

    await expect(jobService.unarrive(id, OFFICE)).rejects.toMatchObject({ status: 409 });
    expect(repo.calls.releases).toHaveLength(0);
  });

  it('refuses a customer', async () => {
    const id = repo.seed({ status: 'arrived', driverId: DRIVER_ID, run: RUN });

    await expect(jobService.unarrive(id, CUSTOMER_ADMIN)).rejects.toMatchObject({ status: 403 });
    expect(repo.calls.releases).toHaveLength(0);
  });
});

describe('commenting', () => {
  it('posts an internal comment with no delivery state', async () => {
    const id = repo.seed({ status: 'booked' });
    const comment = await jobService.addComment(
      id,
      { body: 'Chased the PO', visibility: 'internal' },
      OFFICE,
    );

    // Internal comments are not pushed, so null rather than a timestamp that
    // would imply one.
    expect(comment.deliveredAt).toBeNull();
  });

  it('marks a driver comment as delivered', async () => {
    const id = repo.seed({ status: 'assigned', driverId: 'drv0000000000000000000d1' });
    const comment = await jobService.addComment(
      id,
      { body: 'Gate code 4821', visibility: 'driver' },
      OFFICE,
    );

    // M8.6 — "did they get it" is the first question anyone asks about a
    // message to somebody on the road.
    expect(comment.deliveredAt).not.toBeNull();
  });

  /*
   * M8.6's shape is "between the office and the driver", singular. On an
   * unallocated job there is nobody for the message to reach, and accepting it
   * would put a message in a thread that never gets delivered.
   */
  it('refuses a driver comment on an unallocated job', async () => {
    const id = repo.seed({ status: 'booked', driverId: null });

    await expect(
      jobService.addComment(id, { body: 'On your way?', visibility: 'driver' }, OFFICE),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('confines a customer to the thread they can read', async () => {
    const id = repo.seed({ status: 'booked' });

    // The internal thread is the one place the office talks about the customer.
    await expect(
      jobService.addComment(id, { body: 'Internal note', visibility: 'internal' }, CUSTOMER_ADMIN),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('lets a customer post to their own thread', async () => {
    const id = repo.seed({ status: 'booked' });

    await expect(
      jobService.addComment(id, { body: 'Any update?', visibility: 'customer' }, CUSTOMER_ADMIN),
    ).resolves.toMatchObject({ visibility: 'customer' });
  });

  it('signs the comment with the session’s name, not the request’s', async () => {
    const id = repo.seed({ status: 'booked' });
    const comment = await jobService.addComment(
      id,
      { body: 'Noted', visibility: 'internal' },
      OFFICE,
    );

    expect(comment.author).toBe('Renee Boyle');
    expect(repo.calls.comments[0]?.authorId).toBe(OFFICE.userId);
  });

  it('404s a job that is out of scope', async () => {
    await expect(
      jobService.addComment('f'.repeat(24), { body: 'Hi', visibility: 'customer' }, CUSTOMER_ADMIN),
    ).rejects.toMatchObject({ status: 404 });
  });
});

/*
 * M2.11 — the customer thread is a conversation, so each side is told when the
 * other writes. Before this, an office message sat on a pickup page nobody had
 * a reason to open, and a customer could not answer it at all.
 */
describe('the customer thread is a conversation (M2.11)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stores a customer’s post as from the customer', async () => {
    const id = repo.seed();
    const comment = await jobService.addComment(
      id,
      { body: 'Gate code is now 2291', visibility: 'customer' },
      CUSTOMER_ADMIN,
    );

    expect(comment.fromCustomer).toBe(true);
    expect(repo.calls.comments[0]?.fromCustomer).toBe(true);
  });

  it('never marks the office’s own post as the customer’s', async () => {
    const id = repo.seed();
    const comment = await jobService.addComment(
      id,
      { body: 'Booked for Thursday.', visibility: 'customer' },
      OFFICE,
    );

    expect(comment.fromCustomer).toBe(false);
  });

  /** The office users the bell reaches — one with an email address, one without. */
  const OFFICE_INBOX = [
    { id: 'usr0000000000000000000f1', name: 'Renee Boyle', email: 'renee@plastago.com.au' },
    { id: 'usr0000000000000000000f2', name: 'Night Shift', email: null },
  ];

  /** The pickup's audience — the administrator has email, the supervisor signs in by SMS. */
  const PICKUP_AUDIENCE = [
    { id: CUSTOMER_ADMIN.userId, name: 'Alex Tran', email: 'alex@clarendon.com.au' },
    { id: SUPERVISOR.userId, name: 'Sam Doyle', email: null },
  ];

  it('tells the office when the customer writes, linking to the Customer thread', async () => {
    const notifyOffice = vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue([]);
    const id = repo.seed({ jobNumber: 61_306, accountName: 'Westbrook Homes' });

    const comment = await jobService.addComment(
      id,
      { body: 'Can you come Thursday instead?', visibility: 'customer' },
      SUPERVISOR,
    );

    expect(notifyOffice).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'message',
        title: 'Message from Westbrook Homes — #61306',
        body: 'Sam Doyle: Can you come Thursday instead?',
        href: `/admin/jobs/${id}?tab=comments&thread=customer`,
        // One per message, so a read notification cannot hide the next one.
        subjectKey: `job-comment:${comment.id}`,
        jobId: id,
      }),
    );
  });

  it('emails the office users it notified, where they have an address', async () => {
    vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue(OFFICE_INBOX);
    const id = repo.seed({ jobNumber: 61_306, accountName: 'Westbrook Homes' });

    await jobService.addComment(
      id,
      { body: 'Can you come Thursday instead?', visibility: 'customer' },
      SUPERVISOR,
    );

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      channel: 'email',
      to: 'renee@plastago.com.au',
      subject: 'Message from Westbrook Homes — job #61306',
    });
    expect(sentMessages[0]?.body).toContain('Can you come Thursday instead?');
    expect(sentMessages[0]?.body).toContain(`/admin/jobs/${id}?tab=comments&thread=customer`);
  });

  /*
   * ⚠️ The pickup's audience, not the account's: a site supervisor sees only
   * the pickups they booked, so the booker is named and nobody else is.
   */
  it('tells the people who can see the pickup when the office writes', async () => {
    const notifyAudience = vi.spyOn(notificationService, 'notifyJobAudience').mockResolvedValue([]);
    const notifyOffice = vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue([]);
    const id = repo.seed({
      jobNumber: 61_306,
      siteName: 'Lot 402 Kingsford Smith Avenue',
      bookedByUserId: SUPERVISOR.userId,
    });

    await jobService.addComment(
      id,
      { body: 'Your pickup is booked for Thursday.', visibility: 'customer' },
      OFFICE,
    );

    expect(notifyAudience).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: account.id,
        bookedByUserId: SUPERVISOR.userId,
        category: 'message',
        title: 'New message about pickup #61306',
        body: 'Lot 402 Kingsford Smith Avenue: Your pickup is booked for Thursday.',
        href: `/portal/jobs/${id}#messages`,
      }),
    );
    // The office wrote it; the office does not need telling.
    expect(notifyOffice).not.toHaveBeenCalled();
  });

  it('emails the customer the whole message, with a link back to the thread', async () => {
    vi.spyOn(notificationService, 'notifyJobAudience').mockResolvedValue(PICKUP_AUDIENCE);
    const id = repo.seed({ jobNumber: 61_306, siteName: 'Lot 402 Kingsford Smith Avenue' });

    await jobService.addComment(
      id,
      { body: 'Gate code is 4417 — supervisor on site from 7am.', visibility: 'customer' },
      OFFICE,
    );

    // The supervisor has no email: the bell reached them, and nothing else is sent.
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      channel: 'email',
      to: 'alex@clarendon.com.au',
      subject: 'Message about Lot 402 Kingsford Smith Avenue — job #61306',
    });
    expect(sentMessages[0]?.body).toContain('Gate code is 4417 — supervisor on site from 7am.');
    expect(sentMessages[0]?.body).toContain(`/portal/jobs/${id}#messages`);
  });

  it('sends each email once, however often the notice is repeated', async () => {
    vi.spyOn(notificationService, 'notifyJobAudience').mockResolvedValue(PICKUP_AUDIENCE);
    const id = repo.seed();
    const comment = await jobService.addComment(
      id,
      { body: 'Booked for Thursday.', visibility: 'customer' },
      OFFICE,
    );

    // A retry of the same message — the once-only guard is keyed per person.
    const { jobNotices } = await import('../src/domains/notifications/job-notices.service.js');
    await jobNotices.messagePosted({
      commentId: comment.id,
      jobId: id,
      jobNumber: 61_300,
      siteName: 'Lot 214 Allambie Circuit',
      accountId: account.id,
      accountName: account.name,
      bookedByUserId: null,
      author: OFFICE.name,
      body: comment.body,
      fromCustomer: false,
    });

    expect(sentMessages).toHaveLength(1);
  });

  it('raises nothing for an internal note or a driver message', async () => {
    const notifyAudience = vi.spyOn(notificationService, 'notifyJobAudience').mockResolvedValue([]);
    const notifyOffice = vi.spyOn(notificationService, 'notifyOffice').mockResolvedValue([]);
    const id = repo.seed({ status: 'assigned', driverId: 'drv0000000000000000000d1' });

    await jobService.addComment(id, { body: 'Chased the PO', visibility: 'internal' }, OFFICE);
    await jobService.addComment(id, { body: 'Gate code 4821', visibility: 'driver' }, OFFICE);

    expect(notifyAudience).not.toHaveBeenCalled();
    expect(notifyOffice).not.toHaveBeenCalled();
    expect(sentMessages).toHaveLength(0);
  });

  it('keeps a long message to one readable line in the notification', async () => {
    const notifyOffice = vi
      .spyOn(notificationService, 'notifyOffice')
      .mockResolvedValue(OFFICE_INBOX);
    const id = repo.seed();
    const long = `The board is stacked by the garage.\n\n${'Please bring extra bags. '.repeat(20)}`;

    await jobService.addComment(id, { body: long, visibility: 'customer' }, CUSTOMER_ADMIN);

    const raised = notifyOffice.mock.calls[0]?.[0];
    expect(raised?.body).not.toContain('\n');
    expect(raised?.body.endsWith('…')).toBe(true);
    expect(raised?.body.length).toBeLessThan(170);
    // The email is where the whole message goes.
    expect(sentMessages[0]?.body).toContain(long.trim());
  });

  // The notification is a side effect: the message stands whether or not
  // anybody could be told about it.
  it('still saves the message when nobody can be notified', async () => {
    const id = repo.seed();

    await expect(
      jobService.addComment(id, { body: 'Thanks', visibility: 'customer' }, OFFICE),
    ).resolves.toMatchObject({ visibility: 'customer', fromCustomer: false });
  });
});

describe('the quote is persisted as the job’s own charge lines', () => {
  /*
   * ⚠️ Why this matters: the invoice is a straight COPY of these lines. Rates
   * are effective-dated (M6.2), so re-running the quote at invoice time would
   * silently re-price history the first time somebody edits a rate card — and
   * the invoice has to reproduce what the customer was quoted, to the cent
   * (Risk 1).
   */
  it('writes the quoted lines against the job it created', async () => {
    const created = await jobService.create(draft(), OFFICE);

    expect(quotedCharges).toHaveLength(1);
    expect(quotedCharges[0]?.jobId).toBe(created.id);
    expect(quotedCharges[0]?.lines.length).toBeGreaterThan(0);
  });

  it('persists lines that add up to the price the job was saved at', async () => {
    // The invoice adds these up. If they disagreed with `totalExGst`, the
    // customer would be quoted one figure and billed another.
    await jobService.create(draft(), OFFICE);

    const summed = quotedCharges[0]?.lines.reduce(
      (total, line) => total + Math.round(Number(line.amount) * 100),
      0,
    );

    // Against what the service asked to STORE on the job, which is the figure
    // the customer was quoted.
    expect(summed).toBe(Math.round(Number(repo.calls.lastCreate?.totalExGst) * 100));
  });
});

/*
 * ── Where a job's pin comes from (I3) ──────────────────────────────────────
 * A latitude is a latitude: nothing about the number says whether it is the
 * house or the middle of the suburb, and the two are kilometres apart. These
 * pin the rule that a pin is only kept when it is BETTER than the suburb
 * centre the job would otherwise carry — and that a booking survives every way
 * that lookup can go wrong, because an office user is on the phone to a builder
 * while it happens.
 */
describe('resolving the pin on a booking', () => {
  const KELLYVILLE = { latitude: -33.7118, longitude: 150.9542 };

  it('keeps the suburb pin when the geocoder has no answer', async () => {
    await jobService.create(draft(), OFFICE);

    expect(repo.calls.lastCreate?.latitude).toBe(KELLYVILLE.latitude);
    expect(repo.calls.lastCreate?.longitude).toBe(KELLYVILLE.longitude);
    expect(repo.calls.lastCreate?.locationSource).toBe('suburb');
  });

  it('stores a rooftop match as the job pin', async () => {
    maps.geocode.mockResolvedValueOnce({
      latitude: -33.7035,
      longitude: 150.9431,
      precision: 'rooftop',
      formattedAddress: '46 Allambie Circuit, Kellyville NSW 2155',
    });

    await jobService.create(draft(), OFFICE);

    expect(repo.calls.lastCreate?.latitude).toBe(-33.7035);
    expect(repo.calls.lastCreate?.locationSource).toBe('geocoded');
  });

  /*
   * The common good case in a greenfield estate: the street exists in Google's
   * data but the individual house does not, so the pin is interpolated along
   * the block. Metres out, not kilometres — a driver can work with it.
   */
  it('accepts an interpolated match', async () => {
    maps.geocode.mockResolvedValueOnce({
      latitude: -33.7035,
      longitude: 150.9431,
      precision: 'interpolated',
      formattedAddress: 'Allambie Circuit, Kellyville NSW 2155',
    });

    await jobService.create(draft(), OFFICE);

    expect(repo.calls.lastCreate?.locationSource).toBe('geocoded');
  });

  /*
   * `block` is a street's midpoint and `approximate` is usually the locality's
   * — the same class of answer the job already holds. Storing one would swap a
   * pin we can explain for one we cannot, while marking the job as precisely
   * located, which is what the run optimiser reads.
   */
  it.each(['block', 'approximate'] as const)(
    'rejects a %s match as no better than the suburb',
    async (precision) => {
      maps.geocode.mockResolvedValueOnce({
        latitude: -33.7035,
        longitude: 150.9431,
        precision,
        formattedAddress: 'Kellyville NSW 2155',
      });

      await jobService.create(draft(), OFFICE);

      expect(repo.calls.lastCreate?.latitude).toBe(KELLYVILLE.latitude);
      expect(repo.calls.lastCreate?.locationSource).toBe('suburb');
    },
  );

  /*
   * ⚠️ The failure this exists for. Google answers a half-built estate's
   * address with a real street of the same name in another state, at full
   * ROOFTOP confidence, because as far as it knows that IS the address. The
   * suburb is the one part a human definitely chose from a list, so it wins.
   */
  it('rejects a confident match that landed in another state', async () => {
    maps.geocode.mockResolvedValueOnce({
      // Allambie Circuit, somewhere in Victoria — 700km from Kellyville.
      latitude: -37.8136,
      longitude: 144.9631,
      precision: 'rooftop',
      formattedAddress: '46 Allambie Circuit, Melbourne VIC 3000',
    });

    await jobService.create(draft(), OFFICE);

    expect(repo.calls.lastCreate?.latitude).toBe(KELLYVILLE.latitude);
    expect(repo.calls.lastCreate?.locationSource).toBe('suburb');
  });

  it('accepts a match just inside the drift allowance', async () => {
    // ~11km north of Kellyville — a different suburb, but the right city.
    maps.geocode.mockResolvedValueOnce({
      latitude: -33.6118,
      longitude: 150.9542,
      precision: 'rooftop',
      formattedAddress: '46 Allambie Circuit, Box Hill NSW 2765',
    });

    await jobService.create(draft(), OFFICE);

    expect(repo.calls.lastCreate?.locationSource).toBe('geocoded');
  });

  /*
   * The whole feature is an improvement on a pin the job already has, so there
   * is no failure here worth showing a builder on the phone.
   */
  it('books the job anyway when the geocoder throws', async () => {
    maps.geocode.mockRejectedValueOnce(new Error('ETIMEDOUT'));

    const job = await jobService.create(draft(), OFFICE);

    expect(job.jobNumber).toBeGreaterThan(0);
    expect(repo.calls.lastCreate?.locationSource).toBe('suburb');
  });

  it('does not spend a lookup on a booking with no street address', async () => {
    await jobService.create(draft({ addressLine: '   ' }), OFFICE);

    expect(maps.geocode).not.toHaveBeenCalled();
    expect(repo.calls.lastCreate?.locationSource).toBe('suburb');
  });

  it('sends the picked suburb, not just the typed line', async () => {
    await jobService.create(draft(), OFFICE);

    // The suburb and postcode are what stop Google wandering interstate — they
    // are the parts of the address a human chose from a list.
    expect(maps.geocode).toHaveBeenCalledWith({
      addressLine: '46 Allambie Circuit',
      suburb: 'Kellyville',
      postcode: '2155',
      state: 'NSW',
    });
  });

  it('does not geocode a price preview', async () => {
    // A preview is keystrokes-fast and repeated as the form is filled in.
    // Geocoding each one would bill for answers nothing keeps. Since 25 Nov a
    // preview looks the street up for out of area — but only once a zone has
    // an area, and once per street (see "the estimate, out of area").
    await jobService.preview(draft(), OFFICE);

    expect(maps.geocode).not.toHaveBeenCalled();
  });
});

/*
 * Matt, 21 Oct: exact m² from everyone not on a fixed price. Held by the two
 * booking FORMS only — a call-up or a futile rebook keeps whatever area its
 * source had, so neither can be stranded by this rule.
 */
describe('the exact-m² rule on the booking forms', () => {
  it('refuses a form booking with no area on a per-m² rate card', async () => {
    await expect(
      jobService.create(draft({ expectedAreaM2: 0 }), OFFICE, undefined, { requireArea: true }),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'expectedAreaM2' }] });

    // Refused before anything was written or numbered.
    expect(quotedCharges).toHaveLength(0);
  });

  it('accepts a form booking with an exact area', async () => {
    await expect(
      jobService.create(draft({ expectedAreaM2: 972.62 }), OFFICE, undefined, {
        requireArea: true,
      }),
    ).resolves.toMatchObject({ jobNumber: expect.any(Number) });
  });

  it('leaves the other booking paths as they were', async () => {
    await expect(
      jobService.create(draft({ expectedAreaM2: 0 }), OFFICE, 'call-up'),
    ).resolves.toBeDefined();
  });

  it('does not ask for an area on a hook bin, which has its own set price', async () => {
    // The fake card offers no bins, so the bin is refused for THAT reason —
    // on the freight item, never on the m².
    await expect(
      jobService.create(
        draft({ expectedAreaM2: 0, freightItemId: FREIGHT.hookBin5 }),
        OFFICE,
        undefined,
        {
          requireArea: true,
        },
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'freightItemId' }] });
  });
});

/**
 * "Set m²" on the office job page (23 Oct) — the figure a purchase order left
 * out. The job is re-priced on the card that priced it, and a completed job
 * held for it goes out to be invoiced.
 */
describe('setting the m² a purchase order left out (23 Oct)', () => {
  const ALLOCATOR = { ...OFFICE, roles: ['allocator'] as Role[] };

  beforeEach(() => {
    areaState = {
      status: 'booked',
      invoiceStatus: 'not-invoiced',
      expectedAreaM2: null,
      freightItemId: FREIGHT.bagged,
      itemQuantity: 1,
      rateCardId: '6a000000000000000000c1d0',
    };
    areaWrites.length = 0;
    autoInvoiced.length = 0;
    vi.spyOn(jobService, 'reprice').mockResolvedValue({
      jobNumber: 61_300,
      previous: '220.00',
      next: '375.62',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets it, re-prices the job on its own card, and says so on the timeline', async () => {
    const id = repo.seed();

    const result = await jobService.setArea(id, 972.62, OFFICE);

    expect(areaWrites).toEqual([{ jobId: id, expectedAreaM2: 972.62 }]);
    expect(jobService.reprice).toHaveBeenCalledWith(
      id,
      '6a000000000000000000c1d0',
      expect.anything(),
    );
    expect(repo.calls.events.at(-1)).toMatchObject({ label: 'm² set', detail: '972.62 m²' });
    expect(result).toEqual({ totalExGst: '375.62', invoiced: [], held: [] });
    // Still open — nothing to invoice yet.
    expect(autoInvoiced).toEqual([]);
  });

  it('invoices a completed job that was waiting only for its m²', async () => {
    const id = repo.seed({ status: 'completed' });
    areaState.status = 'completed';

    const result = await jobService.setArea(id, 412.5, OFFICE);

    expect(autoInvoiced).toEqual([id]);
    expect(result.invoiced).toEqual([104_200]);
  });

  it('refuses once the job is on an invoice — a figure the customer was sent never moves', async () => {
    const id = repo.seed({ status: 'completed' });
    areaState.invoiceStatus = 'invoiced';

    await expect(jobService.setArea(id, 412.5, OFFICE)).rejects.toMatchObject({ status: 409 });
    expect(areaWrites).toEqual([]);
  });

  it('refuses a cancelled job', async () => {
    const id = repo.seed({ status: 'cancelled' });
    areaState.status = 'cancelled';

    await expect(jobService.setArea(id, 412.5, OFFICE)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses the allocator, who does not see prices', async () => {
    const id = repo.seed();

    await expect(jobService.setArea(id, 412.5, ALLOCATOR)).rejects.toMatchObject({ status: 403 });
    expect(areaWrites).toEqual([]);
  });

  it('takes an exact figure only — two decimal places, more than 0', () => {
    expect(JobAreaUpdateSchema.safeParse({ expectedAreaM2: 972.62 }).success).toBe(true);
    expect(JobAreaUpdateSchema.safeParse({ expectedAreaM2: 972.625 }).success).toBe(false);
    expect(JobAreaUpdateSchema.safeParse({ expectedAreaM2: 0 }).success).toBe(false);
  });
});

/**
 * Quantity (Matt, 6 Nov: *"two hook bins on site, they'd get charged for
 * two"*). Only a set-price item is counted; a plasterboard job stays at 1.
 */
describe('how many of a freight item (6 Nov)', () => {
  const ALLOCATOR = { ...OFFICE, roles: ['allocator'] as Role[] };

  beforeEach(() => {
    areaState = {
      status: 'booked',
      invoiceStatus: 'not-invoiced',
      expectedAreaM2: null,
      freightItemId: FREIGHT.hookBin5,
      itemQuantity: 1,
      rateCardId: '6a000000000000000000c1d0',
    };
    quantityWrites.length = 0;
    vi.spyOn(jobService, 'reprice').mockResolvedValue({
      jobNumber: 61_300,
      previous: '350.00',
      next: '700.00',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to 1 and takes only a whole number from 1 to 50', () => {
    // A draft that does not say — every older caller — is one of the item.
    expect(JobDraftSchema.shape.itemQuantity.parse(undefined)).toBe(1);
    expect(JobQuantityUpdateSchema.safeParse({ itemQuantity: 2 }).success).toBe(true);
    expect(JobQuantityUpdateSchema.safeParse({ itemQuantity: 50 }).success).toBe(true);
    expect(JobQuantityUpdateSchema.safeParse({ itemQuantity: 0 }).success).toBe(false);
    expect(JobQuantityUpdateSchema.safeParse({ itemQuantity: 51 }).success).toBe(false);
    expect(JobQuantityUpdateSchema.safeParse({ itemQuantity: 1.5 }).success).toBe(false);
    expect(JobQuantityUpdateSchema.safeParse({ itemQuantity: '2' }).success).toBe(false);
  });

  it('refuses a count above 1 on a plasterboard item, naming the field, before anything is written', async () => {
    await expect(
      jobService.create(draft({ freightItemId: FREIGHT.handLoad, itemQuantity: 3 }), OFFICE),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'itemQuantity' }] });
    await expect(
      jobService.preview(draft({ freightItemId: FREIGHT.handLoad, itemQuantity: 3 }), OFFICE),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'itemQuantity' }] });

    expect(quotedCharges).toHaveLength(0);
  });

  it('changes it, re-prices the job on its own card, and says so on the timeline', async () => {
    const id = repo.seed();

    const result = await jobService.setQuantity(id, 2, OFFICE);

    expect(quantityWrites).toEqual([{ jobId: id, itemQuantity: 2 }]);
    expect(jobService.reprice).toHaveBeenCalledWith(
      id,
      '6a000000000000000000c1d0',
      expect.anything(),
    );
    expect(repo.calls.events.at(-1)).toMatchObject({
      label: 'Quantity changed',
      detail: 'Hook bin 5 m³: 1 → 2',
    });
    expect(result).toEqual({ totalExGst: '700.00', invoiced: [], held: [] });
  });

  it('saving the same number again writes nothing and says nothing', async () => {
    const id = repo.seed();
    const events = repo.calls.events.length;

    await jobService.setQuantity(id, 1, OFFICE);

    expect(quantityWrites).toEqual([]);
    expect(jobService.reprice).not.toHaveBeenCalled();
    expect(repo.calls.events).toHaveLength(events);
  });

  it('refuses a plasterboard job, which is not priced by quantity', async () => {
    const id = repo.seed();
    areaState.freightItemId = FREIGHT.bagged;

    await expect(jobService.setQuantity(id, 2, OFFICE)).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'itemQuantity' }],
    });
    expect(quantityWrites).toEqual([]);
  });

  it('refuses once the job is on an invoice — a figure the customer was sent never moves', async () => {
    const id = repo.seed({ status: 'completed' });
    areaState.invoiceStatus = 'invoiced';

    await expect(jobService.setQuantity(id, 2, OFFICE)).rejects.toMatchObject({ status: 409 });
    expect(quantityWrites).toEqual([]);
  });

  it('refuses a cancelled job', async () => {
    const id = repo.seed({ status: 'cancelled' });
    areaState.status = 'cancelled';

    await expect(jobService.setQuantity(id, 2, OFFICE)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses the allocator, who does not see prices', async () => {
    const id = repo.seed();

    await expect(jobService.setQuantity(id, 2, ALLOCATOR)).rejects.toMatchObject({ status: 403 });
    expect(quantityWrites).toEqual([]);
  });

  it('refuses — and writes nothing — when the card no longer prices the bin', async () => {
    const id = repo.seed();
    // The fake card offers no hook bins in Sydney, so pricing 2 of them is refused.
    pricingInputs = {
      id,
      jobNumber: 61_300,
      zoneId: ZONE.sydney,
      expectedAreaM2: null,
      bagCount: 0,
      freightItemId: FREIGHT.hookBin5,
      itemQuantity: 1,
      readyDate: '2026-06-15',
      totalExGst: '350.00',
    };
    const events = repo.calls.events.length;

    try {
      await expect(jobService.setQuantity(id, 2, OFFICE)).rejects.toMatchObject({
        status: 422,
        issues: [{ path: 'freightItemId' }],
      });
      expect(quantityWrites).toEqual([]);
      expect(jobService.reprice).not.toHaveBeenCalled();
      expect(repo.calls.events).toHaveLength(events);
    } finally {
      pricingInputs = null;
    }
  });

  it('is not invoiced from here, even on a completed job', async () => {
    const id = repo.seed({ status: 'completed' });
    areaState.status = 'completed';
    autoInvoiced.length = 0;

    await jobService.setQuantity(id, 3, OFFICE);

    expect(autoInvoiced).toEqual([]);
  });
});

/**
 * Matt, 6 Nov: *"it's the product that's getting sold — it is defining what the
 * brand is, not the customer."* The job freezes its FREIGHT ITEM's brand, which
 * is what its invoice and certificate are issued under.
 */
describe('the brand a job is booked under (6 Nov)', () => {
  const BRICKGO = '0000000000000000000000b3';

  it('is the freight item’s brand, not the customer’s', async () => {
    const original = freightStore.items?.get(FREIGHT.handLoad);
    freightStore.items?.set(FREIGHT.handLoad, { ...original, brandId: BRICKGO });
    try {
      await jobService.create(draft({ freightItemId: FREIGHT.handLoad }), OFFICE);
      expect(repo.calls.lastCreate?.brandId).toBe(BRICKGO);
      // The customer's own brand was something else entirely.
      expect(account.brandId).not.toBe(BRICKGO);
    } finally {
      if (original) freightStore.items?.set(FREIGHT.handLoad, original);
    }
  });
});

/* Matt, 16 Nov: "Show public job link in job card". */
describe('the public job link', () => {
  it('is the job’s photo page link — the same each time — read through the caller’s scope', async () => {
    const job = await jobService.create(draft(), OFFICE);

    const first = await jobService.publicLink(job.id, OFFICE);
    expect(first.url).toBe(`https://erp.example.test/photos/tok-${job.id}`);
    expect(await jobService.publicLink(job.id, OFFICE)).toEqual(first);

    // Looked up through the caller's own scope, as every job read is.
    await jobService.publicLink(job.id, {
      ...CUSTOMER_ADMIN,
      accountId: 'acc000000000000000000099',
    });
    expect(repo.calls.lastScope).toEqual({
      accountId: 'acc000000000000000000099',
      bookedByUserId: null,
      driverId: null,
    });
  });
});
