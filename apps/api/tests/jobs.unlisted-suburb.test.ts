import type { JobDraft, Role } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOutbound,
  makeFakeNotificationRepository,
  recordingProviders,
} from './helpers/fake-outbound.js';
import { createFakeJobRepository } from './helpers/fake-jobs.js';
import { ZONE, createFakeSettingsRepository } from './helpers/fake-settings.js';
import { FREIGHT } from './helpers/fake-freight-items.js';

/**
 * Booking a job, Matt's 7 Dec changes.
 *
 *  • "Induction required" is a CUSTOMER option now: the job takes the
 *    account's, and whatever the draft says is ignored.
 *  • Gate hours are off the forms: a booking that sends none stores null.
 *  • A suburb the system added from a booking's address says so on the job's
 *    timeline — after "Job created", before the out-of-area line.
 *
 * The same doubles as `jobs.service.test.ts`, trimmed to what a booking
 * touches. Out of area itself is pinned in `out-of-area.test.ts`.
 */

let repo: ReturnType<typeof createFakeJobRepository>;
let settings: ReturnType<typeof createFakeSettingsRepository>;

const account = {
  id: 'acc0000000000000000000a1',
  name: 'Clarendon Homes',
  brandId: 'plastago' as const,
  rateCardId: '6a000000000000000000c1d0' as const,
  status: 'active' as const,
  riskAssessmentRequired: true,
  inductionRequired: true,
};

/** The suburb the booking resolves to — flipped per test. */
let place = {
  id: 'place-scone',
  suburb: 'Scone',
  postcode: '2337',
  state: 'NSW',
  zoneId: ZONE.newcastle,
  zoneLabel: 'Newcastle',
  latitude: -32.05,
  longitude: 150.87,
  label: 'Scone NSW 2337',
  archived: false,
  addedFromBooking: true,
};

vi.mock('../src/domains/freight-items/freight-item.repository.js', async () => {
  const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
  return { freightItemRepository: createFakeFreightItemRepository().repository };
});

vi.mock('../src/domains/photo-links/photo-link.service.js', () => ({
  photoLinkService: {
    urlForJob: (jobId: string) => Promise.resolve(`https://erp.example.test/photos/tok-${jobId}`),
    sampleUrl: () => 'https://erp.example.test/photos/sample',
  },
}));

/** Office charges the out-of-area step added. */
const officeCharges: Array<{ jobId: string; code: string; amount: string }> = [];

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  get jobRepository() {
    return {
      ...repo.repository,
      addOfficeCharge: (input: { jobId: string; code: string; amount: string }) => {
        officeCharges.push(input);
        return Promise.resolve('charge-1');
      },
    };
  },
  writeQuotedCharges: () => Promise.resolve(),
}));

vi.mock('../src/domains/dispatch/run.repository.js', () => ({
  runRepository: { closeIfFinished: () => Promise.resolve(false) },
}));

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return settings.repository;
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: (id: string) => Promise.resolve({ ...account, id }),
  },
}));

vi.mock('../src/domains/places/place.service.js', () => ({
  placeService: { require: () => Promise.resolve({ ...place }) },
}));

vi.mock('../src/domains/notifications/notification.repository.js', () => ({
  notificationRepository: makeFakeNotificationRepository(),
}));

// Nothing here may reach Google: no geocode, so the job takes the suburb's pin.
vi.mock('../src/integrations/maps.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/maps.js')>();
  return {
    ...actual,
    getMapsProvider: () => ({
      name: 'test',
      geocode: () => Promise.resolve(null),
      optimiseStopOrder: () => Promise.resolve(null),
    }),
  };
});

let outOfAreaAnswer:
  | { kind: 'inside' }
  | { kind: 'outside'; zoneId: string; zoneLabel: string; km: number }
  | { kind: 'unknown'; zoneId: string; zoneLabel: string } = {
  kind: 'inside',
};
vi.mock('../src/domains/jobs/out-of-area.js', () => ({
  outOfAreaFor: () => Promise.resolve(outOfAreaAnswer),
}));

vi.mock('../src/domains/invoices/invoice.service.js', () => ({
  invoiceService: {
    invoiceCompletedJob: () => Promise.resolve({ held: [], invoiced: [], sent: [] }),
  },
}));

const { jobService, forgetOutOfAreaEstimates, withoutOutOfAreaAmount } =
  await import('../src/domains/jobs/job.service.js');
const { setMessagingProvidersForTests } = await import('../src/integrations/messaging.js');

const OFFICE = {
  userId: 'usr0000000000000000000f1',
  name: 'Renee Boyle',
  roles: ['operations'] as Role[],
  accountId: null,
};

function draft(overrides: Partial<JobDraft> = {}): JobDraft {
  return {
    accountId: account.id,
    siteName: 'Lot 3 Kelly Street',
    lotNumber: '3',
    addressLine: '15 Kelly Street',
    placeId: place.id,
    builderName: 'GJ Gardner',
    purchaseOrderId: null,
    accessNotes: '',
    gateHours: '',
    inductionRequired: false,
    craneAvailable: false,
    siteContactName: '',
    siteContactMobile: '',
    siteContactEmail: '',
    poNumber: '',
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

beforeEach(async () => {
  clearOutbound();
  setMessagingProvidersForTests(recordingProviders());
  repo = createFakeJobRepository();
  settings = createFakeSettingsRepository();
  officeCharges.length = 0;
  outOfAreaAnswer = { kind: 'inside' };
  forgetOutOfAreaEstimates();
  account.inductionRequired = true;
  place = { ...place, addedFromBooking: true };
  await settings.repository.createAdditionalService({
    code: 'out-of-area',
    label: 'Out of area',
    kind: 'fixed',
    value: '2.00',
    requiresApproval: false,
  });
});

describe('induction required (Matt, 7 Dec)', () => {
  it('is the customer’s setting — the draft’s tick is ignored', async () => {
    await jobService.create(draft({ inductionRequired: false }), OFFICE);
    expect(repo.calls.lastCreate?.inductionRequired).toBe(true);

    account.inductionRequired = false;
    await jobService.create(draft({ inductionRequired: true }), OFFICE);
    expect(repo.calls.lastCreate?.inductionRequired).toBe(false);
  });
});

describe('gate hours (off the forms, 7 Dec)', () => {
  it('stores null when none are sent, and keeps what an older client still sends', async () => {
    await jobService.create(draft({ gateHours: '' }), OFFICE);
    expect(repo.calls.lastCreate?.gateHours).toBeNull();

    await jobService.create(draft({ gateHours: ' 7am-3pm ' }), OFFICE);
    expect(repo.calls.lastCreate?.gateHours).toBe('7am-3pm');
  });
});

describe('a suburb added automatically from a booking (Matt, 7 Dec)', () => {
  it('says so on the timeline, between "Job created" and the out-of-area charge', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.newcastle, zoneLabel: 'Newcastle', km: 90 };

    await jobService.create(draft(), OFFICE);

    expect(repo.calls.events.map((event) => event.label)).toEqual([
      'Job created',
      'Suburb added automatically',
      'Out of area',
    ]);
    expect(repo.calls.events[1]).toMatchObject({
      actor: 'System',
      status: null,
      detail:
        'Scone NSW 2337 was not one of our suburbs. It was added automatically under Newcastle ' +
        'from a booking’s address, so this job is priced as Newcastle — check it under ' +
        'Settings → Pricing → Zones & suburbs.',
    });
    // Priced in the zone the suburb was added under, and charged the km as usual.
    expect(repo.calls.lastCreate?.zoneId).toBe(ZONE.newcastle);
    expect(repo.calls.lastCreate?.suburb).toBe('Scone');
    expect(officeCharges).toEqual([
      expect.objectContaining({ code: 'out-of-area', amount: '180.00' }),
    ]);
    // With its dollar sign (7 Dec QA: it read "180.00 ex GST added").
    expect(repo.calls.events[2]?.detail).toBe(
      '90 km by road beyond Newcastle — $180.00 ex GST added',
    );
  });

  it('says nothing for a suburb the office added', async () => {
    place = { ...place, addedFromBooking: false };

    await jobService.create(draft(), OFFICE);

    expect(repo.calls.events.map((event) => event.label)).toEqual(['Job created']);
  });

  it('never fails the booking when the note cannot be written', async () => {
    const appendEvent = repo.repository.appendEvent.bind(repo.repository);
    repo.repository.appendEvent = (input) =>
      input.label === 'Suburb added automatically'
        ? Promise.reject(new Error('write failed'))
        : appendEvent(input);

    await expect(jobService.create(draft(), OFFICE)).resolves.toMatchObject({
      jobNumber: expect.any(Number),
    });
  });
});

/*
 * 7 Dec QA: the portal's plain note asks the server, so it matches the charge
 * however the suburb was chosen — a supervisor who picked an outside suburb by
 * hand used to see no note and still be charged.
 */
describe('willBeOutOfArea — the plain note, no figure', () => {
  const PIN = { latitude: -32.93, longitude: 151.78, radiusKm: 40 };

  it('is no while no zone has an area (Google is not asked)', async () => {
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.newcastle, zoneLabel: 'Newcastle', km: 90 };
    await expect(jobService.willBeOutOfArea(place.id, '15 Kelly Street')).resolves.toBe(false);
  });

  it('is yes when the booking would charge the km, and no inside a zone', async () => {
    await settings.repository.setZonePin(ZONE.newcastle, PIN);
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.newcastle, zoneLabel: 'Newcastle', km: 90 };
    await expect(jobService.willBeOutOfArea(place.id, '15 Kelly Street')).resolves.toBe(true);

    outOfAreaAnswer = { kind: 'inside' };
    await expect(jobService.willBeOutOfArea(place.id, '2 Other Street')).resolves.toBe(false);
  });

  it('is yes when the distance could not be had — the office adds it by hand', async () => {
    await settings.repository.setZonePin(ZONE.newcastle, PIN);
    outOfAreaAnswer = { kind: 'unknown', zoneId: ZONE.newcastle, zoneLabel: 'Newcastle' };
    await expect(jobService.willBeOutOfArea(place.id, '15 Kelly Street')).resolves.toBe(true);
  });

  it('is no when the out-of-area charge is switched off', async () => {
    await settings.repository.setZonePin(ZONE.newcastle, PIN);
    await settings.repository.setAdditionalServiceActive('out-of-area', false);
    outOfAreaAnswer = { kind: 'outside', zoneId: ZONE.newcastle, zoneLabel: 'Newcastle', km: 90 };
    await expect(jobService.willBeOutOfArea(place.id, '15 Kelly Street')).resolves.toBe(false);
  });
});

/*
 * 7 Dec QA: the allocator may not see money — the job card drops charges and
 * totals for them — so the out-of-area step is kept to its km.
 */
describe('the out-of-area step for a caller who may not see money', () => {
  it('keeps the km and drops the amount', () => {
    expect(withoutOutOfAreaAmount('51 km by road beyond Sydney — $102.00 ex GST added')).toBe(
      '51 km by road beyond Sydney',
    );
    // Steps written before the dollar sign was added.
    expect(withoutOutOfAreaAmount('215 km by road beyond Sydney — 1,430.00 ex GST added')).toBe(
      '215 km by road beyond Sydney',
    );
    // The "add it by hand" step names no amount, and is left as it is.
    const unknown =
      'Outside every zone — the nearest is Sydney — but the road distance could not be worked out. Add the Out of area charge by hand.';
    expect(withoutOutOfAreaAmount(unknown)).toBe(unknown);
  });
});
