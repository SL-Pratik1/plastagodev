import { AccountSchema, OPEN_JOB_STATUSES, type Role } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeAccountRepository } from './helpers/fake-accounts.js';

/**
 * Matt, 7 Dec — "Induction required option can be removed as this should be a
 * customer option, not a per-site option."
 *
 * The induction rule moved off the booking form and onto the customer. These
 * pin the service rules a fake repository can prove: only the office may change
 * it, the change reaches the customer's OPEN jobs (the user's decision, 7 Dec —
 * exactly like the risk assessment), each changed job's trail says who did it,
 * and re-sending the same value writes nothing new.
 *
 * How Mongo applies the open-jobs filter is covered against a real database in
 * `induction.integration.test.ts`.
 */

let repo: ReturnType<typeof createFakeAccountRepository>;

// A GETTER, not a value: `vi.mock` factories hoist above every import, so the
// fake does not exist yet when this runs.
vi.mock('../src/domains/accounts/account.repository.js', () => ({
  get accountRepository() {
    return repo.repository;
  },
}));

/*
 * The open-jobs write, faked to a recorder: which statuses the service asks
 * for, and what it writes on each changed job's trail, are the rules under
 * test. `changed` is what the "database" reports back as actually changed.
 */
const openJobSync = {
  calls: [] as Array<{ accountId: string; required: boolean; statuses: readonly string[] }>,
  /** Calls to the risk-assessment twin — must stay empty here. */
  riskCalls: 0,
  changed: [] as Array<{ id: string; jobNumber: number }>,
  events: [] as Array<{
    jobId: string;
    label: string;
    actor: string;
    status: string | null;
    detail?: string | null;
  }>,
};

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: {
    setInductionOnOpenJobs: (accountId: string, required: boolean, statuses: readonly string[]) => {
      openJobSync.calls.push({ accountId, required, statuses: [...statuses] });
      return Promise.resolve(openJobSync.changed);
    },
    setRiskAssessmentOnOpenJobs: () => {
      openJobSync.riskCalls += 1;
      return Promise.resolve([]);
    },
    appendEvent: (input: (typeof openJobSync.events)[number]) => {
      openJobSync.events.push(input);
      return Promise.resolve();
    },
  },
}));

const { accountService } = await import('../src/domains/accounts/account.service.js');
const { InductionBodySchema } = await import('../src/domains/accounts/account.schemas.js');

const OFFICE = { roles: ['office-staff'] as Role[], accountId: null, name: 'Renee Alvarez' };
const CUSTOMER = { roles: ['customer-administrator'] as Role[], accountId: 'a'.repeat(24) };

beforeEach(() => {
  repo = createFakeAccountRepository();
  openJobSync.calls.length = 0;
  openJobSync.riskCalls = 0;
  openJobSync.changed = [];
  openJobSync.events.length = 0;
});

describe('the customer’s induction rule (Matt, 7 Dec)', () => {
  it('lets the office turn it on, and returns an account the contract accepts', async () => {
    const id = repo.seedAccount({ code: 'IND001' });

    const account = await accountService.setInductionRequired(id, true, OFFICE);

    expect(account.inductionRequired).toBe(true);
    expect(() => AccountSchema.parse(account)).not.toThrow();
  });

  it('lets the office turn it off again', async () => {
    const id = repo.seedAccount({ code: 'IND002', inductionRequired: true });

    const account = await accountService.setInductionRequired(id, false, OFFICE);

    expect(account.inductionRequired).toBe(false);
  });

  it('starts off on a new customer', async () => {
    const id = repo.seedAccount({ code: 'IND003' });
    const account = await accountService.get(id, OFFICE);
    expect(account.inductionRequired).toBe(false);
  });

  it('carries the rule onto open jobs, including one a driver is on now', async () => {
    const id = repo.seedAccount({ code: 'IND004' });

    await accountService.setInductionRequired(id, true, OFFICE);

    expect(openJobSync.calls).toHaveLength(1);
    expect(openJobSync.calls[0]).toMatchObject({ accountId: id, required: true });
    // The same boundary as the risk assessment — booked, assigned, in transit, arrived.
    expect(openJobSync.calls[0]?.statuses).toEqual([...OPEN_JOB_STATUSES]);
    expect(openJobSync.calls[0]?.statuses).toContain('arrived');
  });

  // An audit next year must see the rule the job was actually done under.
  it('leaves finished jobs on the rule they were done under', async () => {
    const id = repo.seedAccount({ code: 'IND005' });

    await accountService.setInductionRequired(id, true, OFFICE);

    for (const finished of ['completed', 'admin-complete', 'futile', 'cancelled']) {
      expect(openJobSync.calls[0]?.statuses).not.toContain(finished);
    }
  });

  it('notes the change on each job it changed, naming who changed it', async () => {
    const id = repo.seedAccount({ code: 'IND006' });
    openJobSync.changed = [
      { id: 'job0000000000000000000001', jobNumber: 61_501 },
      { id: 'job0000000000000000000002', jobNumber: 61_502 },
    ];

    await accountService.setInductionRequired(id, true, OFFICE);

    expect(openJobSync.events.map((event) => event.jobId)).toEqual([
      'job0000000000000000000001',
      'job0000000000000000000002',
    ]);
    for (const event of openJobSync.events) {
      expect(event).toEqual({
        jobId: event.jobId,
        label: 'Site induction now required',
        actor: 'Renee Alvarez',
        // A note on the trail, not a status change.
        status: null,
        detail: 'The customer’s rule changed after this job was booked.',
      });
    }
  });

  it('says so on the trail when it is switched off', async () => {
    const id = repo.seedAccount({ code: 'IND007', inductionRequired: true });
    openJobSync.changed = [{ id: 'job0000000000000000000003', jobNumber: 61_503 }];

    await accountService.setInductionRequired(id, false, OFFICE);

    expect(openJobSync.calls[0]).toMatchObject({ required: false });
    expect(openJobSync.events).toHaveLength(1);
    expect(openJobSync.events[0]?.label).toBe('Site induction no longer required');
  });

  it('names the office when the session carries no name', async () => {
    const id = repo.seedAccount({ code: 'IND008' });
    openJobSync.changed = [{ id: 'job0000000000000000000004', jobNumber: 61_504 }];

    await accountService.setInductionRequired(id, true, {
      roles: ['operations'] as Role[],
      accountId: null,
    });

    expect(openJobSync.events[0]?.actor).toBe('The office');
  });

  /*
   * Re-sending what is already stored: the repository reports no job as
   * changed (it only writes jobs not already on the rule), so the trails stay
   * clean and the answer is the same account.
   */
  it('writes nothing new when the same value is sent again', async () => {
    const id = repo.seedAccount({ code: 'IND009', inductionRequired: true });
    openJobSync.changed = [];

    const account = await accountService.setInductionRequired(id, true, OFFICE);

    expect(account.inductionRequired).toBe(true);
    expect(openJobSync.events).toHaveLength(0);
  });

  it('leaves the risk-assessment rule alone', async () => {
    const id = repo.seedAccount({ code: 'IND010' });

    const account = await accountService.setInductionRequired(id, true, OFFICE);

    expect(account.riskAssessmentRequired).toBe(false);
    expect(openJobSync.riskCalls).toBe(0);
  });

  // It changes what every driver on their sites is warned about. Not a customer's call.
  it('refuses a customer, before anything is written', async () => {
    const id = repo.seedAccount({ code: 'OWN001', id: CUSTOMER.accountId });

    await expect(accountService.setInductionRequired(id, true, CUSTOMER)).rejects.toMatchObject({
      status: 403,
      message: 'Only the office can change the induction rule',
    });

    expect(openJobSync.calls).toHaveLength(0);
    expect((await accountService.get(id, OFFICE)).inductionRequired).toBe(false);
  });

  it('refuses a site supervisor too', async () => {
    const id = repo.seedAccount({ code: 'OWN002', id: CUSTOMER.accountId });

    await expect(
      accountService.setInductionRequired(id, true, {
        ...CUSTOMER,
        roles: ['customer-site-supervisor'] as Role[],
      }),
    ).rejects.toMatchObject({ status: 403 });

    expect(openJobSync.calls).toHaveLength(0);
  });

  it('404s an account that does not exist, touching no jobs', async () => {
    await expect(
      accountService.setInductionRequired('c'.repeat(24), true, OFFICE),
    ).rejects.toMatchObject({ status: 404 });

    expect(openJobSync.calls).toHaveLength(0);
  });
});

describe('the induction request body', () => {
  it('takes a boolean', () => {
    expect(InductionBodySchema.parse({ required: true })).toEqual({ required: true });
    expect(InductionBodySchema.parse({ required: false })).toEqual({ required: false });
  });

  it('refuses a missing or non-boolean value', () => {
    expect(InductionBodySchema.safeParse({}).success).toBe(false);
    expect(InductionBodySchema.safeParse({ required: 'yes' }).success).toBe(false);
  });

  // Strict: the booking form's old key is refused by name, not silently dropped.
  it('refuses a key it does not know', () => {
    const result = InductionBodySchema.safeParse({ required: true, inductionRequired: true });
    expect(result.success).toBe(false);
  });
});
