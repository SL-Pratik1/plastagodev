import {
  JobChargeChangeSchema,
  JobChargeRemoveSchema,
  chargeQuantityProblem,
} from '@plastago/shared';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chargeChangeRule, type ChargeRuleContext } from '../src/domains/jobs/charge-changes.js';

/**
 * Editing and removing a charge on the job card (Matt, 27 Nov — the go-live
 * blocker: "you can add a charge, but you can't remove it").
 *
 * The rule itself, the quantity limits and the request shape — all pure — and
 * the two routes over HTTP: who may call them and what a bad body gets back.
 * What the change does to the job, the invoice and the timeline is in
 * `jobs.charge-change.integration.test.ts`, against a real Mongo.
 */

/* ── HTTP: the service is a spy, the session a header ───────────────────── */

vi.mock('../src/middleware/require-auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/require-auth.js')>();
  const { AppError } = await import('../src/lib/app-error.js');
  return {
    ...actual,
    requireAuth: (
      req: import('express').Request,
      _res: import('express').Response,
      next: import('express').NextFunction,
    ) => {
      const userId = req.get('x-test-user');
      if (!userId) {
        next(AppError.unauthenticated('Sign in to continue'));
        return;
      }
      const role = req.get('x-test-role') ?? 'operations';
      req.auth = { userId, name: 'Test Person', role, roles: [role], accountId: null };
      next();
    },
  };
});

const service = vi.hoisted(() => ({ changeCharge: vi.fn(), removeCharge: vi.fn() }));

vi.mock('../src/domains/jobs/job.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/domains/jobs/job.service.js')>();
  return { ...actual, jobService: { ...actual.jobService, ...service } };
});

const { createServer } = await import('../src/server.js');
const app = createServer();

const JOB = '6566f0f0f0f0f0f0f0f0f0a1';
const CHARGE = '6566f0f0f0f0f0f0f0f0f0b2';
const WAS = { quantity: 2, amount: '60.00' };
const RESULT = {
  jobNumber: 70001,
  description: 'Fuel levy',
  before: { quantity: 2, unitRate: '30.00', amount: '60.00' },
  after: { quantity: 3, unitRate: '30.00', amount: '90.00' },
  invoiceLabel: null,
};

function patch(role: string, body: unknown) {
  return request(app)
    .patch(`/api/v1/jobs/${JOB}/charges/${CHARGE}`)
    .set('x-test-user', 'u-1')
    .set('x-test-role', role)
    .send(body as object);
}

function remove(role: string, body: unknown) {
  return request(app)
    .post(`/api/v1/jobs/${JOB}/charges/${CHARGE}/remove`)
    .set('x-test-user', 'u-1')
    .set('x-test-role', role)
    .send(body as object);
}

beforeEach(() => {
  service.changeCharge.mockReset().mockResolvedValue(RESULT);
  service.removeCharge.mockReset().mockResolvedValue({ ...RESULT, after: null });
});

describe('who may change a charge', () => {
  it.each(['super-admin', 'operations', 'office-staff'])(
    'lets %s change and remove',
    async (role) => {
      const changed = await patch(role, { quantity: 3, reason: 'Typed 2, meant 3', was: WAS });
      expect(changed.status).toBe(200);
      expect(changed.body).toEqual(RESULT);

      const removed = await remove(role, { reason: 'Added by mistake', was: WAS });
      expect(removed.status).toBe(200);
    },
  );

  it.each(['allocator', 'customer-administrator', 'customer-site-supervisor', 'driver'])(
    'refuses %s, and never reaches the service',
    async (role) => {
      const changed = await patch(role, { quantity: 3, reason: 'Typed 2, meant 3', was: WAS });
      expect(changed.status).toBe(403);
      expect(changed.body.error.code).toBe('FORBIDDEN');

      const removed = await remove(role, { reason: 'Added by mistake', was: WAS });
      expect(removed.status).toBe(403);

      expect(service.changeCharge).not.toHaveBeenCalled();
      expect(service.removeCharge).not.toHaveBeenCalled();
    },
  );

  it('refuses a caller who is not signed in', async () => {
    const response = await request(app)
      .patch(`/api/v1/jobs/${JOB}/charges/${CHARGE}`)
      .send({ quantity: 3, reason: 'Typed 2, meant 3', was: WAS });
    expect(response.status).toBe(401);
  });
});

describe('what a bad request gets back', () => {
  it.each([
    ['no reason', { quantity: 3, was: WAS }, 'body.reason'],
    ['a two-letter reason', { quantity: 3, reason: 'no', was: WAS }, 'body.reason'],
    ['a blank reason', { quantity: 3, reason: '     ', was: WAS }, 'body.reason'],
    ['a 301-character reason', { quantity: 3, reason: 'x'.repeat(301), was: WAS }, 'body.reason'],
    ['a quantity of 0', { quantity: 0, reason: 'Typed it wrong', was: WAS }, 'body.quantity'],
    ['a negative quantity', { quantity: -1, reason: 'Typed it wrong', was: WAS }, 'body.quantity'],
    [
      'a quantity as text',
      { quantity: 'three', reason: 'Typed it wrong', was: WAS },
      'body.quantity',
    ],
    ['no "was"', { quantity: 3, reason: 'Typed it wrong' }, 'body.was'],
  ])('422 for %s, naming the field', async (_label, body, path) => {
    const response = await patch('office-staff', body);
    expect(response.status).toBe(422);
    expect(response.body.error.issues.map((issue: { path: string }) => issue.path)).toContainEqual(
      expect.stringContaining(path),
    );
    expect(service.changeCharge).not.toHaveBeenCalled();
  });

  it('says why in words the dialog can show', async () => {
    const response = await patch('office-staff', { quantity: 0, reason: 'x', was: WAS });
    const messages = response.body.error.issues.map((issue: { message: string }) => issue.message);
    expect(messages).toContain('More than 0 — to take the charge off, use Delete');
    expect(messages).toContain('Say why — it is kept with the change');
  });

  it('422 for a removal with no reason', async () => {
    const response = await remove('office-staff', { was: WAS });
    expect(response.status).toBe(422);
    expect(service.removeCharge).not.toHaveBeenCalled();
  });

  // The house rule (validate.ts): a malformed id in the ADDRESS is "not found".
  it('404 for ids that are not ids', async () => {
    const response = await request(app)
      .patch('/api/v1/jobs/not-a-job/charges/nor-this')
      .set('x-test-user', 'u-1')
      .set('x-test-role', 'office-staff')
      .send({ quantity: 3, reason: 'Typed it wrong', was: WAS });
    expect(response.status).toBe(404);
    expect(service.changeCharge).not.toHaveBeenCalled();
  });
});

/* ── The request shape ───────────────────────────────────────────────────── */

describe('the request shape', () => {
  it('trims the reason it keeps', () => {
    const parsed = JobChargeChangeSchema.parse({
      quantity: 3,
      reason: '  Typed 2, meant 3  ',
      was: WAS,
    });
    expect(parsed.reason).toBe('Typed 2, meant 3');
  });

  it('lets a percentage recalculation leave the quantity out', () => {
    expect(JobChargeChangeSchema.safeParse({ reason: 'Job was re-priced', was: WAS }).success).toBe(
      true,
    );
  });

  it('needs a reason to remove', () => {
    expect(JobChargeRemoveSchema.safeParse({ reason: '', was: WAS }).success).toBe(false);
    expect(JobChargeRemoveSchema.safeParse({ reason: 'Duplicate', was: WAS }).success).toBe(true);
  });
});

/* ── The quantity limits — one rule for the dialog and the API ───────────── */

describe('what a new quantity may be', () => {
  it.each([
    ['fuel-levy', 3, null],
    ['fuel-levy', 999, null],
    ['fuel-levy', 0, 'More than 0 — to take the charge off, use Delete'],
    ['fuel-levy', -2, 'More than 0 — to take the charge off, use Delete'],
    ['fuel-levy', 2.5, 'A whole number — this charge is counted'],
    ['fuel-levy', 1000, 'That is too many — at most 999'],
    ['extra-bags', 1.5, 'A whole number — this charge is counted'],
    ['out-of-area', 12.5, null],
    ['out-of-area', 12.25, null],
    ['out-of-area', 12.555, 'At most two decimals'],
    ['out-of-area', 10_000, 'Check the figure — at most 9,999'],
    ['extra-load-time', 7.5, null],
    ['fuel-levy', Number.NaN, 'Enter the new quantity'],
  ] as const)('%s × %s → %s', (code, quantity, problem) => {
    expect(chargeQuantityProblem(code, quantity)).toBe(problem);
  });
});

/* ── The rule ────────────────────────────────────────────────────────────── */

const OPEN: ChargeRuleContext = { jobStatus: 'booked', percentage: false, invoice: null };
const OFFICE_FIXED = {
  code: 'fuel-levy',
  source: 'office',
  approvalState: 'not-required',
  addedOnInvoiceKind: null,
} as const;

const UNSENT = {
  label: 'PGE-104103',
  sent: false,
  sentOn: null,
  inXero: false,
  lineCount: 3,
  typedLineCount: 0,
};

describe('what may be done to a charge', () => {
  it('an office charge on an open job: change the quantity, or remove it', () => {
    expect(chargeChangeRule(OFFICE_FIXED, OPEN)).toEqual({
      edit: 'quantity',
      remove: true,
      note: null,
    });
  });

  it('a percentage charge is recalculated, not given a quantity', () => {
    expect(
      chargeChangeRule(
        { ...OFFICE_FIXED, code: 'fuel-levy-percent' },
        { ...OPEN, percentage: true },
      ),
    ).toEqual({ edit: 'recalculate', remove: true, note: null });
  });

  it('out of area (a system charge) may be corrected or waived', () => {
    expect(
      chargeChangeRule({ ...OFFICE_FIXED, code: 'out-of-area', source: 'system' }, OPEN),
    ).toEqual({ edit: 'quantity', remove: true, note: null });
  });

  it('extra load time (a system charge) is treated like any extra', () => {
    expect(
      chargeChangeRule(
        { ...OFFICE_FIXED, code: 'extra-load-time', source: 'system', approvalState: 'approved' },
        OPEN,
      ).edit,
    ).toBe('quantity');
  });

  it.each([
    ['area-charge', 'Set m²'],
    ['weight-charge', 'Set kg'],
    ['freight-item', 'Change quantity'],
    ['hook-bin', 'Change quantity'],
    ['service-fee', 'rate card'],
    ['recycling-bags', 'bags booked'],
  ] as const)('a rate-card line (%s) points to %s instead', (code, pointer) => {
    const rule = chargeChangeRule({ ...OFFICE_FIXED, code, source: 'system' }, OPEN);
    expect(rule.edit).toBeNull();
    expect(rule.remove).toBe(false);
    expect(rule.note).toContain(pointer);
  });

  it('a rate-card line on an unsent invoice also points to that invoice', () => {
    const rule = chargeChangeRule(
      { ...OFFICE_FIXED, code: 'area-charge', source: 'system' },
      { ...OPEN, jobStatus: 'completed', invoice: UNSENT },
    );
    expect(rule.note).toContain('invoice PGE-104103');
  });

  it('a driver charge still pending stays with Approvals', () => {
    const rule = chargeChangeRule(
      { ...OFFICE_FIXED, code: 'contamination', source: 'driver', approvalState: 'pending' },
      OPEN,
    );
    expect(rule).toEqual({
      edit: null,
      remove: false,
      note: 'Waiting for approval — approve or reject it in Approvals',
    });
  });

  it('a pending charge the OFFICE added may still be corrected', () => {
    expect(chargeChangeRule({ ...OFFICE_FIXED, approvalState: 'pending' }, OPEN).edit).toBe(
      'quantity',
    );
  });

  it('an approved driver charge may be corrected', () => {
    expect(
      chargeChangeRule(
        { ...OFFICE_FIXED, code: 'extra-bags', source: 'driver', approvalState: 'approved' },
        OPEN,
      ),
    ).toEqual({ edit: 'quantity', remove: true, note: null });
  });

  it('a rejected charge is a record, not money', () => {
    const rule = chargeChangeRule({ ...OFFICE_FIXED, approvalState: 'rejected' }, OPEN);
    expect(rule.edit).toBeNull();
    expect(rule.remove).toBe(false);
    expect(rule.note).toMatch(/Rejected/);
  });

  it('nothing on a cancelled job', () => {
    const rule = chargeChangeRule(OFFICE_FIXED, { ...OPEN, jobStatus: 'cancelled' });
    expect(rule).toEqual({
      edit: null,
      remove: false,
      note: 'The job was cancelled, so nothing on it is billed',
    });
  });

  it('a sent invoice locks it, names the invoice and says what to do instead', () => {
    const rule = chargeChangeRule(OFFICE_FIXED, {
      ...OPEN,
      jobStatus: 'completed',
      invoice: { ...UNSENT, sent: true, sentOn: '26 Nov 2026' },
    });
    expect(rule.edit).toBeNull();
    expect(rule.remove).toBe(false);
    expect(rule.note).toBe(
      'On invoice PGE-104103, which has been sent (26 Nov 2026), so it can’t change. ' +
        'Correct it in Xero with a credit note, or add a new charge for anything still owed.',
    );
  });

  it('an unsent invoice already in Xero locks it too', () => {
    const rule = chargeChangeRule(OFFICE_FIXED, {
      ...OPEN,
      jobStatus: 'completed',
      invoice: { ...UNSENT, sent: true, inXero: true },
    });
    expect(rule.note).toContain('which is already in Xero');
  });

  it('the sent invoice wins over every other reason', () => {
    const rule = chargeChangeRule(
      { ...OFFICE_FIXED, approvalState: 'rejected' },
      { ...OPEN, invoice: { ...UNSENT, sent: true, sentOn: '1 Dec 2026' } },
    );
    expect(rule.note).toMatch(/^On invoice PGE-104103/);
  });

  it('on an unsent invoice it may change and come off', () => {
    expect(chargeChangeRule(OFFICE_FIXED, { ...OPEN, invoice: UNSENT })).toEqual({
      edit: 'quantity',
      remove: true,
      note: null,
    });
  });

  it('an unsent invoice with typed-in lines is not rebuilt — nothing offered', () => {
    const rule = chargeChangeRule(OFFICE_FIXED, {
      ...OPEN,
      invoice: { ...UNSENT, typedLineCount: 1 },
    });
    expect(rule).toEqual({
      edit: null,
      remove: false,
      note: 'Invoice PGE-104103 has lines typed in by hand, so it can’t be rebuilt from the job — this charge can’t change while it is on it',
    });
  });

  it('on no invoice, but the job has one typed in by hand: locked, pointing to it', () => {
    const sent = chargeChangeRule(OFFICE_FIXED, {
      ...OPEN,
      jobStatus: 'completed',
      typedJobInvoice: { ...UNSENT, sent: true, typedLineCount: 2 },
    });
    expect(sent).toEqual({
      edit: null,
      remove: false,
      note: 'This job’s invoice PGE-104103 was typed in by hand, not built from its charges, so this charge can’t be matched to it — correct the invoice in Xero with a credit note',
    });
    const unsent = chargeChangeRule(OFFICE_FIXED, {
      ...OPEN,
      jobStatus: 'completed',
      typedJobInvoice: { ...UNSENT, typedLineCount: 2 },
    });
    expect(unsent.note).toMatch(/change the figures on the invoice instead$/);
  });

  it('a charge ON a built invoice is judged by that invoice, not the typed one', () => {
    expect(
      chargeChangeRule(OFFICE_FIXED, {
        ...OPEN,
        invoice: UNSENT,
        typedJobInvoice: { ...UNSENT, label: 'PGE-100001', sent: true, typedLineCount: 2 },
      }).edit,
    ).toBe('quantity');
  });

  it('the only line on an unsent invoice may change but not come off', () => {
    const rule = chargeChangeRule(OFFICE_FIXED, { ...OPEN, invoice: { ...UNSENT, lineCount: 1 } });
    expect(rule.edit).toBe('quantity');
    expect(rule.remove).toBe(false);
    expect(rule.note).toContain('only line on invoice PGE-104103');
  });

  it('a percentage added ON an invoice is a share of that invoice — changed there', () => {
    const rule = chargeChangeRule(
      { ...OFFICE_FIXED, code: 'fuel-levy-percent', addedOnInvoiceKind: 'base' },
      { ...OPEN, percentage: true, invoice: UNSENT },
    );
    expect(rule.edit).toBeNull();
    expect(rule.remove).toBe(true);
    expect(rule.note).toContain('change its line there');
  });
});
