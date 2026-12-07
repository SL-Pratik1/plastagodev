import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The portal's monthly report over HTTP: only a customer ADMINISTRATOR may read
 * it (7 Dec, found in QA).
 *
 * It is the whole account — every site, with charges. A site supervisor's
 * screen never offered it, but the API answered them, so one supervisor could
 * read every other site's money and tonnage.
 *
 * Never reaches Mongo: the report service is a spy.
 */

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
      const role = req.get('x-test-role') ?? 'customer-administrator';
      req.auth = {
        userId,
        name: 'Test Person',
        role,
        roles: [role],
        accountId: 'acc000000000000000000001',
      };
      next();
    },
  };
});

// The terms are signed: that gate reads Mongo, and is not what is under test.
vi.mock('../src/domains/terms/terms.gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/domains/terms/terms.gate.js')>();
  return {
    ...actual,
    requireSignedTerms: (
      _req: import('express').Request,
      _res: import('express').Response,
      next: import('express').NextFunction,
    ) => {
      next();
    },
  };
});

const reports = vi.hoisted(() => ({ monthlyVolume: vi.fn() }));

vi.mock('../src/domains/reports/report.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/domains/reports/report.service.js')>();
  return { ...actual, reportService: { ...actual.reportService, ...reports } };
});

const { createServer } = await import('../src/server.js');
const app = createServer();

let user = 0;

function monthlyAs(role: string) {
  return request(app)
    .get('/api/v1/portal/report/monthly?from=2026-11-01&to=2026-11-30')
    .set('x-test-user', `user-${String(user)}`)
    .set('x-test-role', role);
}

beforeEach(() => {
  user += 1;
  reports.monthlyVolume.mockReset().mockResolvedValue({
    rows: [],
    byMonth: [],
    totalJobs: 0,
    totalAreaM2: 0,
    totalChargesExGst: '0.00',
  });
});

describe('GET /portal/report/monthly', () => {
  it('answers a customer administrator', async () => {
    const res = await monthlyAs('customer-administrator');

    expect(res.status).toBe(200);
    expect(reports.monthlyVolume).toHaveBeenCalledTimes(1);
  });

  it('refuses a site supervisor, without building the report', async () => {
    const res = await monthlyAs('customer-site-supervisor');

    expect(res.status).toBe(403);
    expect(reports.monthlyVolume).not.toHaveBeenCalled();
  });
});
