import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PICKUP_VOLUME_MAX_ROWS } from '@plastago/shared';
import { JobModel } from '../src/domains/jobs/job.model.js';
import { reportRepository } from '../src/domains/reports/report.repository.js';
import { PickupVolumeQuerySchema } from '../src/domains/reports/report.schemas.js';
import { ZoneModel } from '../src/domains/settings/settings.model.js';

/**
 * Matt's Pickup Volumes report (2 Nov), on a real database.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • **Sydney days.** A pickup at 8:30am on 1 August is 22:30 UTC on 31 July;
 *    it belongs to August's report, and midnight-thirty on 1 September does not.
 *  • **Several customers at once** — and none meaning all of them.
 *  • **Matt's order** (customer → zone → day) and his columns, with an
 *    unweighed job left BLANK, never reported as 0 kg.
 *  • **A capped table never moves the charts**: totals cover every job.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_pickup_volumes_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

beforeEach(async () => {
  if (!reachable) return;
  await JobModel.collection.deleteMany({});
  await ZoneModel.collection.deleteMany({});
  await ZoneModel.collection.insertMany([
    { _id: SYDNEY, slug: 'sydney', label: 'Sydney', displayOrder: 1 },
    { _id: NEWCASTLE, slug: 'newcastle', label: 'Newcastle', displayOrder: 2 },
  ]);
});

const SYDNEY = new mongoose.Types.ObjectId();
const NEWCASTLE = new mongoose.Types.ObjectId();
const CLARENDON = new mongoose.Types.ObjectId();
const DOMAINE = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
const BAGGED = new mongoose.Types.ObjectId();
const HOOK_BIN = new mongoose.Types.ObjectId();

let jobNumber = 61_000;

/** A completed pickup as the jobs collection stores one. */
function pickup(overrides: Record<string, unknown> = {}) {
  jobNumber += 1;
  return {
    _id: new mongoose.Types.ObjectId(),
    jobNumber,
    status: 'completed',
    accountId: CLARENDON,
    accountName: 'Clarendon Homes (NSW) Pty Ltd',
    freightItemId: BAGGED,
    zoneId: SYDNEY,
    poNumber: `2991${String(jobNumber)}/097`,
    addressLine: 'Lot 143 (#8) Chestnut Close',
    suburb: 'Minmi',
    expectedAreaM2: 1059.4,
    recoveredWeightKg: 616,
    // Noon in Sydney on 13 August.
    completedAt: new Date('2026-08-13T02:00:00.000Z'),
    ...overrides,
  };
}

const AUGUST = {
  from: '2026-08-01',
  to: '2026-08-31',
  freightItemIds: [] as string[],
  suburb: null,
  zoneId: null,
  driverId: null,
};

describe('the Pickup Volumes report', () => {
  it('counts a pickup by the SYDNEY day it happened on', async ({ skip }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany([
      // 8:30am on 1 Aug in Sydney — 22:30 UTC on 31 Jul.
      pickup({ completedAt: new Date('2026-07-31T22:30:00.000Z') }),
      // 00:30 on 1 Sep in Sydney — 14:30 UTC on 31 Aug. September's, not August's.
      pickup({ completedAt: new Date('2026-08-31T14:30:00.000Z') }),
    ]);

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(report.rows.map((row) => row.pickedUpOn)).toEqual(['2026-08-01']);
    expect(report.byDay).toEqual([{ date: '2026-08-01', jobs: 1, weightKg: 616 }]);
  });

  it('runs for several customers at once, and for every customer when none is chosen', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany([
      pickup(),
      pickup({ accountId: DOMAINE, accountName: 'Domaine Homes (NSW) Pty Ltd' }),
      pickup({ accountId: OTHER, accountName: 'Someone Else Pty Ltd' }),
    ]);

    const two = await reportRepository.pickupVolumes({
      ...AUGUST,
      accountIds: [CLARENDON.toHexString(), DOMAINE.toHexString()],
    });
    const all = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(new Set(two.rows.map((row) => row.customer))).toEqual(
      new Set(['Clarendon Homes (NSW) Pty Ltd', 'Domaine Homes (NSW) Pty Ltd']),
    );
    expect(two.totalJobs).toBe(2);
    expect(all.totalJobs).toBe(3);
  });

  it('narrows to the freight items chosen, and none means every item (16 Nov)', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany([
      pickup(),
      pickup({ freightItemId: HOOK_BIN, recoveredWeightKg: 1200 }),
      pickup({ freightItemId: HOOK_BIN, recoveredWeightKg: 800 }),
    ]);

    const bins = await reportRepository.pickupVolumes({
      ...AUGUST,
      accountIds: [],
      freightItemIds: [HOOK_BIN.toHexString()],
    });
    const all = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(bins.totalJobs).toBe(2);
    // The charts and totals narrow with the table.
    expect(bins.totalWeightKg).toBe(2000);
    expect(bins.byZone.reduce((sum, zone) => sum + zone.weightKg, 0)).toBe(2000);
    expect(all.totalJobs).toBe(3);
  });

  it('lists only completed pickups, customer → zone → day, with Matt’s columns', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany([
      pickup({ zoneId: SYDNEY, completedAt: new Date('2026-08-20T02:00:00.000Z') }),
      pickup({ zoneId: NEWCASTLE, completedAt: new Date('2026-08-28T02:00:00.000Z') }),
      pickup({ zoneId: NEWCASTLE, completedAt: new Date('2026-08-03T02:00:00.000Z') }),
      pickup({ accountId: DOMAINE, accountName: 'Domaine Homes (NSW) Pty Ltd' }),
      pickup({ status: 'admin-complete', zoneId: SYDNEY }),
      // Never collected — no place on a volume report.
      pickup({ status: 'cancelled' }),
      pickup({ status: 'futile' }),
    ]);

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(
      report.rows.map((row) => [row.customer.split(' ')[0], row.zone, row.pickedUpOn]),
    ).toEqual([
      ['Clarendon', 'Newcastle', '2026-08-03'],
      ['Clarendon', 'Newcastle', '2026-08-28'],
      ['Clarendon', 'Sydney', '2026-08-13'],
      ['Clarendon', 'Sydney', '2026-08-20'],
      ['Domaine', 'Sydney', '2026-08-13'],
    ]);
    expect(report.rows[0]).toMatchObject({
      address: 'Lot 143 (#8) Chestnut Close',
      suburb: 'Minmi',
      areaM2: 1059.4,
      weightKg: 616,
    });
    expect(report.rows[0]?.jobRef).toMatch(/^2991\d+\/097$/);
  });

  it('leaves an unweighed job blank — never 0 kg — and says so in the total', async ({ skip }) => {
    if (!reachable) skip();
    const { recoveredWeightKg: _dropped, ...noWeight } = pickup();
    await JobModel.collection.insertMany([noWeight, pickup({ recoveredWeightKg: null })]);

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(report.rows.map((row) => row.weightKg)).toEqual([null, null]);
    expect(report.totalWeightKg).toBeNull();
    expect(report.byDay[0]?.weightKg).toBe(0);
  });

  it('totals the kilograms by day and by zone, zones in the office’s order', async ({ skip }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany([
      pickup({ zoneId: NEWCASTLE, recoveredWeightKg: 583 }),
      pickup({ zoneId: SYDNEY, recoveredWeightKg: 616 }),
      pickup({
        zoneId: SYDNEY,
        recoveredWeightKg: 400,
        completedAt: new Date('2026-08-27T02:00:00.000Z'),
      }),
    ]);

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(report.byDay).toEqual([
      { date: '2026-08-13', jobs: 2, weightKg: 1199 },
      { date: '2026-08-27', jobs: 1, weightKg: 400 },
    ]);
    expect(report.byZone.map((zone) => [zone.label, zone.weightKg])).toEqual([
      ['Sydney', 1016],
      ['Newcastle', 583],
    ]);
    expect(report.totalWeightKg).toBe(1599);
    expect(report.totalAreaM2).toBeCloseTo(1059.4 * 3);
  });

  it('caps the table, but the charts and totals still cover every job', async ({ skip }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany(
      Array.from({ length: PICKUP_VOLUME_MAX_ROWS + 1 }, () => pickup({ recoveredWeightKg: 1 })),
    );

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(report.rows).toHaveLength(PICKUP_VOLUME_MAX_ROWS);
    expect(report.truncated).toBe(true);
    expect(report.totalJobs).toBe(PICKUP_VOLUME_MAX_ROWS + 1);
    expect(report.totalWeightKg).toBe(PICKUP_VOLUME_MAX_ROWS + 1);
  });
});

/*
 * 7 Dec — every bagged job is weighed now, m²-only customers' included, and a
 * hand load always took a share of the tip-off. A customer shown square
 * metres only sees kg on a job charged per kg alone — in the rows, the daily
 * and zone figures and the total. The office still sees every kg.
 */
describe('the kg a customer is shown (7 Dec)', () => {
  const perKg = { weightChargeKind: 'per-kg' };
  const perM2 = { weightChargeKind: 'per-m2' };

  async function seed() {
    await JobModel.collection.insertMany([
      // Crane-weighed bagged job on an m²-priced rate — hidden.
      pickup({ appliedRate: perM2, recoveredWeightKg: 616 }),
      // A hand load's estimated share — hidden.
      pickup({ appliedRate: perM2, recoveredWeightKg: 383, zoneId: NEWCASTLE }),
      // Charged per kg — always shown.
      pickup({ appliedRate: perKg, recoveredWeightKg: 240 }),
    ]);
  }

  it('shows and adds up only the per-kg job for a customer shown m² only', async ({ skip }) => {
    if (!reachable) skip();
    await seed();

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] }, 'per-kg');

    expect(report.rows.map((row) => row.weightKg).sort()).toEqual([240, null, null]);
    expect(report.totalWeightKg).toBe(240);
    expect(report.byDay).toEqual([{ date: '2026-08-13', jobs: 3, weightKg: 240 }]);
    expect(report.byZone.map((zone) => [zone.label, zone.weightKg])).toEqual([
      ['Sydney', 240],
      ['Newcastle', 0],
    ]);
    // Jobs and m² are not weight: every pickup still counts.
    expect(report.totalJobs).toBe(3);
  });

  it('reports no kg at all when nothing shown was weighed', async ({ skip }) => {
    if (!reachable) skip();
    await JobModel.collection.insertMany([pickup({ appliedRate: perM2 }), pickup()]);

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] }, 'per-kg');

    expect(report.rows.map((row) => row.weightKg)).toEqual([null, null]);
    expect(report.totalWeightKg).toBeNull();
  });

  it('shows every kg to the office, and to a customer shown m² and kg', async ({ skip }) => {
    if (!reachable) skip();
    await seed();

    const report = await reportRepository.pickupVolumes({ ...AUGUST, accountIds: [] });

    expect(report.totalWeightKg).toBe(616 + 383 + 240);
  });

  it('applies the same rule to the portal’s by-site report', async ({ skip }) => {
    if (!reachable) skip();
    await seed();
    const filters = {
      from: AUGUST.from,
      to: AUGUST.to,
      accountId: CLARENDON.toHexString(),
      suburb: null,
      zoneId: null,
      driverId: null,
    };

    const hidden = await reportRepository.volume(filters, 'per-kg');
    const all = await reportRepository.volume(filters, 'every');

    expect(hidden.map((row) => row.weightKg)).toEqual([240]);
    expect(all.map((row) => row.weightKg)).toEqual([616 + 383 + 240]);
  });
});

describe('the report’s address', () => {
  const id = () => new mongoose.Types.ObjectId().toHexString();

  it('takes several customers as one comma-separated parameter, each counted once', () => {
    const [a, b] = [id(), id()];
    const parsed = PickupVolumeQuerySchema.parse({
      from: '2026-08-01',
      to: '2026-08-31',
      accountIds: `${a}, ${b},${a},`,
    });
    expect(parsed.accountIds).toEqual([a, b]);
  });

  it('takes freight items the same way, and none means every item (16 Nov)', () => {
    const [a, b] = [id(), id()];
    const parsed = PickupVolumeQuerySchema.parse({
      from: '2026-08-01',
      to: '2026-08-31',
      freightItemIds: `${a},${b}, ${a}`,
    });
    expect(parsed.freightItemIds).toEqual([a, b]);
    expect(
      PickupVolumeQuerySchema.parse({ from: '2026-08-01', to: '2026-08-31' }).freightItemIds,
    ).toEqual([]);
    expect(
      PickupVolumeQuerySchema.safeParse({
        from: '2026-08-01',
        to: '2026-08-31',
        freightItemIds: 'hook-bin',
      }).success,
    ).toBe(false);
  });

  it('means every customer when none is given', () => {
    expect(
      PickupVolumeQuerySchema.parse({ from: '2026-08-01', to: '2026-08-31' }).accountIds,
    ).toEqual([]);
  });

  it('refuses a customer id that is not one, and more than fifty customers', () => {
    expect(
      PickupVolumeQuerySchema.safeParse({
        from: '2026-08-01',
        to: '2026-08-31',
        accountIds: 'clarendon',
      }).success,
    ).toBe(false);
    const many = Array.from({ length: 51 }, id).join(',');
    const result = PickupVolumeQuerySchema.safeParse({
      from: '2026-08-01',
      to: '2026-08-31',
      accountIds: many,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('up to 50 customers');
  });
});
