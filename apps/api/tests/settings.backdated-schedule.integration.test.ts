import { ZoneRateInputSchema, type ZoneRateInput } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { ZoneRateModel } from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';
import { settingsService } from '../src/domains/settings/settings.service.js';

/**
 * "Change prices" starting on a date BETWEEN two existing schedules, on a real
 * database (found in QA, 26 Nov).
 *
 * The window that already covered the new start date had an end date of its
 * own — the day before the next schedule — and only OPEN windows were being
 * cut. It kept running over the new schedule, so two price rows covered the
 * same days and Price history showed "23 Nov to 25 Nov" next to "25 Nov to
 * 25 Nov". The rule that has to hold: the windows tile, with no gap and no
 * overlap, whichever order they were issued in.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_backdated_schedule_test';
const ADMIN = { roles: ['super-admin'] as const, accountId: null, userId: 'u1', name: 'Admin' };

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    // Index builds finish first, or one lands after the drop and leaves the database behind.
    await settleModelInit();
    await mongoose.connection.dropDatabase();
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await settleModelInit();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

function rate(zoneId: string, serviceCharge: string): ZoneRateInput {
  return ZoneRateInputSchema.parse({ zoneId, serviceCharge, ratePerM2: '0.1600' });
}

/** Each row's window as Sydney days, oldest first: "2026-06-01→2026-06-14 220.00". */
async function windowsOf(cardId: string): Promise<string[]> {
  const day = (at: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(at);
  const rows = await ZoneRateModel.find({ rateCardId: cardId })
    .sort({ effectiveFrom: 1 })
    .lean<{ effectiveFrom: Date; effectiveTo: Date | null; serviceCharge: unknown }[]>();
  return rows.map(
    (row) =>
      `${day(row.effectiveFrom)}→${row.effectiveTo ? day(row.effectiveTo) : 'open'} ${String(row.serviceCharge)}`,
  );
}

describe('a schedule issued between two others', () => {
  it('cuts the window that covered its start date, so nothing overlaps', async (context) => {
    if (!reachable) context.skip();

    const zone = await settingsService.createZone(
      { label: 'Sydney', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    const card = await settingsRepository.createRateCard({
      label: 'Standard',
      effectiveFrom: '2026-06-01',
      zones: [rate(zone.id, '200.00')],
    });
    // A later schedule first: June now ends on the 30th.
    await settingsRepository.issueSchedule(card, '2026-07-01', [rate(zone.id, '240.00')]);
    expect(await windowsOf(card)).toEqual([
      '2026-06-01→2026-06-30 200.00',
      '2026-07-01→open 240.00',
    ]);

    // Then one back-dated into the middle of June.
    await settingsRepository.issueSchedule(card, '2026-06-15', [rate(zone.id, '220.00')]);

    expect(await windowsOf(card)).toEqual([
      '2026-06-01→2026-06-14 200.00',
      '2026-06-15→2026-06-30 220.00',
      '2026-07-01→open 240.00',
    ]);
  });

  it('still closes an open window when the new schedule goes after it', async (context) => {
    if (!reachable) context.skip();

    const zone = await settingsService.createZone(
      { label: 'Central Coast', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    const card = await settingsRepository.createRateCard({
      label: 'Tier 2',
      effectiveFrom: '2026-06-01',
      zones: [rate(zone.id, '200.00')],
    });
    await settingsRepository.issueSchedule(card, '2026-08-01', [rate(zone.id, '210.00')]);

    expect(await windowsOf(card)).toEqual([
      '2026-06-01→2026-07-31 200.00',
      '2026-08-01→open 210.00',
    ]);
  });
});
