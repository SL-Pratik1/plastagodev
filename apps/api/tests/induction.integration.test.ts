import mongoose from 'mongoose';
import { OPEN_JOB_STATUSES } from '@plastago/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccountModel, ContactModel } from '../src/domains/accounts/account.model.js';
import {
  accountRepository,
  type CreateAccountInput,
} from '../src/domains/accounts/account.repository.js';
import { JobModel } from '../src/domains/jobs/job.model.js';
import { jobRepository } from '../src/domains/jobs/job.repository.js';
import { ZONE } from './helpers/fake-settings.js';

/**
 * Matt, 7 Dec — the induction rule as a CUSTOMER setting, on a real Mongo.
 *
 * ── Why these are not in the service suite ────────────────────────────────
 * The service suite fakes its repositories, and a fake accepts whatever filter
 * it is handed. Each thing below is a filter or a default whose mistake would
 * be invisible there and visible to a driver:
 *
 *  • a new customer, and one saved before 7 Dec, read as "no induction";
 *  • the switch reaches the customer's OPEN jobs and nothing else — not their
 *    finished jobs, and never another customer's;
 *  • a repeat is a no-op, and switching off never "changes" a job that showed
 *    no badge to begin with.
 *
 * Skips where there is no Mongo, like the other integration suites.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_induction_test';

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
  if (reachable) {
    await Promise.all([
      AccountModel.deleteMany({}),
      ContactModel.deleteMany({}),
      JobModel.deleteMany({}),
    ]);
  }
});

const OFFICE_SCOPE = { accountId: null };
const ACCOUNT = new mongoose.Types.ObjectId();
const OTHER_ACCOUNT = new mongoose.Types.ObjectId();
const JOB_ZONE = new mongoose.Types.ObjectId();

let codeNumber = 0;
let nextJobNumber = 71_000;

async function createCustomer(overrides: Partial<CreateAccountInput> = {}): Promise<string> {
  codeNumber += 1;
  const created = await accountRepository.create({
    code: `IND${String(codeNumber).padStart(3, '0')}`,
    name: 'Westbrook Homes Pty Ltd',
    accountType: 'builder',
    brandId: new mongoose.Types.ObjectId().toHexString(),
    rateCardId: new mongoose.Types.ObjectId().toHexString(),
    poPolicy: 'not-required',
    captureMode: 'area-only',
    abn: '12345678901',
    paymentTermsDays: 30,
    primaryZoneId: ZONE.sydney,
    notes: '',
    contact: null,
    receivesCertificates: false,
    certificateDelivery: 'email',
    certificateEmails: [],
    certificateType: 'm2-and-kg',
    termsRequired: false,
    ...overrides,
  });
  return created.id;
}

/**
 * A job with the fields the filter reads.
 *
 * Raw `insertOne` rather than `JobModel.create`, as in the risk-assessment
 * suite: a job carries a long tail of required fields that have nothing to do
 * with what is under test. `inductionRequired: 'absent'` leaves the field out
 * entirely — a job from before it existed.
 */
async function job(input: {
  status: string;
  accountId?: mongoose.Types.ObjectId;
  inductionRequired?: boolean | 'absent';
}): Promise<mongoose.Types.ObjectId> {
  nextJobNumber += 1;
  const { insertedId } = await JobModel.collection.insertOne({
    jobNumber: nextJobNumber,
    status: input.status,
    accountId: input.accountId ?? ACCOUNT,
    accountName: 'Westbrook Homes',
    siteName: `Lot ${String(nextJobNumber)} Kingsford Smith Avenue`,
    suburb: 'Austral',
    zoneId: JOB_ZONE,
    readyDate: '2026-12-08',
    targetDate: '2026-12-15',
    serviceLevel: 'standard',
    riskAssessmentRequired: false,
    ...(input.inductionRequired === 'absent'
      ? {}
      : { inductionRequired: input.inductionRequired ?? false }),
  });
  return insertedId;
}

async function flagOf(id: mongoose.Types.ObjectId): Promise<boolean | undefined> {
  const row = await JobModel.collection.findOne({ _id: id });
  return row?.inductionRequired as boolean | undefined;
}

describe('the customer’s induction rule is stored on the account', () => {
  it('starts off on a new customer', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.inductionRequired).toBe(false);
  });

  it('reads a customer saved before 7 Dec as off', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    await AccountModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $unset: { inductionRequired: '' } },
    );

    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.inductionRequired).toBe(false);
  });

  it('switches on and off, and a repeat still counts as found', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    expect(await accountRepository.setInductionRequired(id, true)).toBe(true);
    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.inductionRequired).toBe(true);

    // Same value again: nothing modified, but the account exists — not a 404.
    expect(await accountRepository.setInductionRequired(id, true)).toBe(true);

    expect(await accountRepository.setInductionRequired(id, false)).toBe(true);
    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.inductionRequired).toBe(false);
  });

  it('leaves the risk-assessment rule alone', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    await accountRepository.setInductionRequired(id, true);

    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.riskAssessmentRequired).toBe(
      false,
    );
  });

  it('reports an account that does not exist', async ({ skip }) => {
    if (!reachable) skip();

    expect(
      await accountRepository.setInductionRequired(
        new mongoose.Types.ObjectId().toHexString(),
        true,
      ),
    ).toBe(false);
    expect(await accountRepository.setInductionRequired('not-an-id', true)).toBe(false);
  });
});

describe('the induction rule reaches open jobs only', () => {
  it('changes every open job on the account, including one a driver is on', async ({ skip }) => {
    if (!reachable) skip();

    const open = await Promise.all(OPEN_JOB_STATUSES.map((status) => job({ status })));

    const changed = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      true,
      OPEN_JOB_STATUSES,
    );

    expect(changed.map((row) => row.id).sort()).toEqual(open.map((id) => id.toHexString()).sort());
    for (const id of open) expect(await flagOf(id)).toBe(true);
  });

  it('leaves finished jobs on the rule they were done under', async ({ skip }) => {
    if (!reachable) skip();

    const finished = await Promise.all(
      ['completed', 'admin-complete', 'futile', 'cancelled'].map((status) => job({ status })),
    );

    const changed = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      true,
      OPEN_JOB_STATUSES,
    );

    expect(changed).toEqual([]);
    for (const id of finished) expect(await flagOf(id)).toBe(false);
  });

  it('never touches another customer’s jobs', async ({ skip }) => {
    if (!reachable) skip();

    const theirs = await job({ status: 'arrived', accountId: OTHER_ACCOUNT });

    await jobRepository.setInductionOnOpenJobs(ACCOUNT.toHexString(), true, OPEN_JOB_STATUSES);

    expect(await flagOf(theirs)).toBe(false);
  });

  it('reports only the jobs it changed, so a repeat is a no-op', async ({ skip }) => {
    if (!reachable) skip();

    await job({ status: 'assigned', inductionRequired: true });
    const stale = await job({ status: 'arrived', inductionRequired: false });

    const first = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      true,
      OPEN_JOB_STATUSES,
    );
    const second = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      true,
      OPEN_JOB_STATUSES,
    );

    expect(first.map((row) => row.id)).toEqual([stale.toHexString()]);
    expect(second).toEqual([]);
  });

  it('switches it off the same way', async ({ skip }) => {
    if (!reachable) skip();

    const on = await job({ status: 'booked', inductionRequired: true });
    const done = await job({ status: 'completed', inductionRequired: true });

    const changed = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      false,
      OPEN_JOB_STATUSES,
    );

    expect(changed.map((row) => row.id)).toEqual([on.toHexString()]);
    expect(await flagOf(on)).toBe(false);
    // Finished with an induction, and its record keeps saying so.
    expect(await flagOf(done)).toBe(true);
  });

  /*
   * A job from before the field existed shows no badge. Switching the rule
   * OFF must not report it as changed — that would put "Site induction no
   * longer required" on the trail of a job that never had one.
   */
  it('does not report a job without the field as changed when switching off', async ({ skip }) => {
    if (!reachable) skip();

    const legacy = await job({ status: 'booked', inductionRequired: 'absent' });

    const changed = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      false,
      OPEN_JOB_STATUSES,
    );

    expect(changed).toEqual([]);
    expect(await flagOf(legacy)).toBeUndefined();
  });

  it('switches a job without the field on', async ({ skip }) => {
    if (!reachable) skip();

    const legacy = await job({ status: 'assigned', inductionRequired: 'absent' });

    const changed = await jobRepository.setInductionOnOpenJobs(
      ACCOUNT.toHexString(),
      true,
      OPEN_JOB_STATUSES,
    );

    expect(changed.map((row) => row.id)).toEqual([legacy.toHexString()]);
    expect(await flagOf(legacy)).toBe(true);
  });

  it('ignores a malformed account id', async ({ skip }) => {
    if (!reachable) skip();

    await job({ status: 'booked' });

    expect(
      await jobRepository.setInductionOnOpenJobs('not-an-id', true, OPEN_JOB_STATUSES),
    ).toEqual([]);
  });
});
