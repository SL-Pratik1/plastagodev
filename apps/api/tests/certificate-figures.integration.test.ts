import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { JobModel } from '../src/domains/jobs/job.model.js';
import { reportRepository } from '../src/domains/reports/report.repository.js';
import { FREIGHT } from './helpers/fake-freight-items.js';

/**
 * Which pickups on a certificate carried an m² — on a real database.
 *
 * Matt, 16 Nov: "There needs to be 2 different types of recycling certificates:
 * m² & kg / kg only." The customer chooses (24 Nov), but a certificate covering
 * a pickup with no m² prints kg only, because an m² total that leaves pickups
 * out would not be true of the kilograms beside it. The service decides that
 * from `areaJobs`, so the count itself is what this protects.
 *
 * ⚠️ At the repository level on purpose: the service suite mocks this query, so
 * a missing or zero area counted as "has m²" would only show here.
 */
const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_certificate_figures_test';

const ACCOUNT = new mongoose.Types.ObjectId();
const BRAND = new mongoose.Types.ObjectId();
/** 2pm in Sydney on 15 July — inside the one-day period below. */
const COMPLETED_AT = new Date('2026-07-15T04:00:00.000Z');
const PERIOD = { accountId: ACCOUNT.toHexString(), from: '2026-07-15', to: '2026-07-15' };

let reachable = false;
let jobNumber = 91_000;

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
  await JobModel.deleteMany({});
});

/**
 * A completed, crane-weighed pickup. `area` is what `expectedAreaM2` holds:
 * a number, null, or `'missing'` for a row written before the field existed.
 */
async function pickup(
  area: number | null | 'missing',
  kg: number,
  extra: Record<string, unknown> = {},
) {
  jobNumber += 1;
  await JobModel.collection.insertOne({
    ...extra,
    _id: new mongoose.Types.ObjectId(),
    jobNumber,
    accountId: ACCOUNT,
    accountName: 'QA Account',
    brandId: BRAND,
    siteName: 'Lot 1 Example Rise',
    status: 'completed',
    completedAt: COMPLETED_AT,
    freightItemId: new mongoose.Types.ObjectId(FREIGHT.bagged),
    ...(area === 'missing' ? {} : { expectedAreaM2: area }),
    recoveredWeightKg: kg,
    recoveredWeightBasis: 'actual',
  });
}

describe('certificate figures — which pickups carried an m² (24 Nov)', () => {
  it('counts every pickup that has one', async ({ skip }) => {
    if (!reachable) skip();
    await pickup(100, 860);
    await pickup(60, 410);

    const figures = await reportRepository.certificateFigures(PERIOD);

    expect(figures).toMatchObject({ jobs: 2, areaJobs: 2, areaM2: 160, weightKg: 1270 });
  });

  it('does not count a pickup whose m² is null, missing or zero', async ({ skip }) => {
    if (!reachable) skip();
    await pickup(100, 860);
    await pickup(null, 1240);
    await pickup('missing', 300);
    await pickup(0, 200);

    const figures = await reportRepository.certificateFigures(PERIOD);

    expect(figures).toMatchObject({ jobs: 4, areaJobs: 1, weightKg: 2600 });
  });

  it('reports no m² at all when no pickup had one — never 0 m²', async ({ skip }) => {
    if (!reachable) skip();
    await pickup(null, 1240);

    const figures = await reportRepository.certificateFigures(PERIOD);

    expect(figures).toMatchObject({ jobs: 1, areaJobs: 0, areaM2: null, weightKg: 1240 });
  });

  it('says nothing was found, with no m², for a period with no pickups', async ({ skip }) => {
    if (!reachable) skip();

    const figures = await reportRepository.certificateFigures(PERIOD);

    expect(figures).toMatchObject({ jobs: 0, areaJobs: 0, areaM2: null });
  });
});

/*
 * 7 Dec — every bagged job is crane-weighed now, m²-only customers' included.
 * A customer shown square metres only must not start receiving certificates
 * for kg they were never given: only a per-kg job — weighed before 7 Dec too —
 * is certifiable for them. A customer shown m² and kg is unchanged.
 */
describe('certificate figures — only the kg the customer is shown (7 Dec)', () => {
  const perKg = { appliedRate: { weightChargeKind: 'per-kg' } };
  const perM2 = { appliedRate: { weightChargeKind: 'per-m2' } };

  it('certifies only the per-kg job for a customer shown m² only', async ({ skip }) => {
    if (!reachable) skip();
    await pickup(100, 860, perM2);
    await pickup(null, 240, perKg);

    const figures = await reportRepository.certificateFigures({ ...PERIOD, shown: 'per-kg' });

    expect(figures).toMatchObject({ jobs: 1, weightKg: 240 });
  });

  it('finds nothing to certify when no job of theirs is per kg', async ({ skip }) => {
    if (!reachable) skip();
    await pickup(100, 860, perM2);
    await pickup(60, 410);

    const figures = await reportRepository.certificateFigures({ ...PERIOD, shown: 'per-kg' });

    expect(figures).toMatchObject({ jobs: 0 });
  });

  it('certifies every weighed job for a customer shown m² and kg, as before', async ({ skip }) => {
    if (!reachable) skip();
    await pickup(100, 860, perM2);
    await pickup(null, 240, perKg);

    const figures = await reportRepository.certificateFigures({ ...PERIOD, shown: 'every' });

    expect(figures).toMatchObject({ jobs: 2, weightKg: 1100 });
  });
});
