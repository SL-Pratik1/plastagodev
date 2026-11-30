import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeInvoiceRepository } from './helpers/fake-invoices.js';
import { createFakeSettingsRepository } from './helpers/fake-settings.js';

/**
 * Holding invoices for approval (27 Nov), over HTTP through the real
 * `createServer()`: who may flip the switch, who may count and send, and what
 * a bad request is told. The rules themselves are pinned in the service tests;
 * this proves the routes are wired to them and gated in front of them.
 *
 * No Mongo: the settings and invoice repositories are the in-memory fakes.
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
      const role = req.get('x-test-role') ?? 'operations';
      const accountId = role.startsWith('customer-') ? 'acc0000000000000000000a1' : null;
      req.auth = { userId, name: 'Matt Ryan', role, roles: [role], accountId };
      next();
    },
  };
});

let settings: ReturnType<typeof createFakeSettingsRepository>;
let invoices: ReturnType<typeof createFakeInvoiceRepository>;

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return settings.repository;
  },
}));

vi.mock('../src/domains/invoices/invoice.repository.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/invoices/invoice.repository.js')>();
  return {
    UNSENT_STATUSES: actual.UNSENT_STATUSES,
    get invoiceRepository() {
      return invoices.repository;
    },
  };
});

const { createServer } = await import('../src/server.js');
const app = createServer();

const USER = 'usr0000000000000000000a0';

beforeEach(() => {
  settings = createFakeSettingsRepository();
  invoices = createFakeInvoiceRepository();
});

function putSending(role: string, body: unknown) {
  return request(app)
    .put('/api/v1/settings/invoicing/sending')
    .set('x-test-user', USER)
    .set('x-test-role', role)
    .send(body as object);
}

describe('PUT /settings/invoicing/sending', () => {
  it('lets a Super Admin choose Send automatically, and answers with who changed it', async () => {
    const response = await putSending('super-admin', { mode: 'automatic' });

    expect(response.status).toBe(200);
    expect(response.body.sending).toMatchObject({ mode: 'automatic', changedBy: 'Matt Ryan' });
    await expect(settings.repository.invoiceSendingMode()).resolves.toBe('automatic');
  });

  it.each(['operations', 'office-staff', 'allocator', 'driver', 'customer-administrator'])(
    'refuses %s with 403 and changes nothing',
    async (role) => {
      const response = await putSending(role, { mode: 'automatic' });

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
      await expect(settings.repository.invoiceSendingMode()).resolves.toBe('hold');
    },
  );

  it('answers a value that is neither with 422 and says what the choices are', async () => {
    const response = await putSending('super-admin', { mode: 'whenever' });

    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body.error)).toContain(
      'Choose Hold for approval or Send automatically',
    );
    await expect(settings.repository.invoiceSendingMode()).resolves.toBe('hold');
  });

  it('refuses a caller who is not signed in', async () => {
    const response = await request(app)
      .put('/api/v1/settings/invoicing/sending')
      .send({ mode: 'automatic' });

    expect(response.status).toBe(401);
  });
});

describe('GET /invoices/counts', () => {
  it('counts the two worklists for the office', async () => {
    invoices.seed({ status: 'draft' });
    invoices.seed({ status: 'awaiting-po' });
    invoices.seed({ status: 'sent' });

    const response = await request(app)
      .get('/api/v1/invoices/counts')
      .set('x-test-user', USER)
      .set('x-test-role', 'office-staff');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ waitingForApproval: 1, awaitingPo: 1 });
  });

  it.each(['allocator', 'driver', 'customer-administrator'])('refuses %s', async (role) => {
    const response = await request(app)
      .get('/api/v1/invoices/counts')
      .set('x-test-user', USER)
      .set('x-test-role', role);

    expect(response.status).toBe(403);
  });
});

describe('POST /invoices/send', () => {
  it.each(['allocator', 'customer-administrator'])('refuses %s', async (role) => {
    const draft = invoices.seed({ status: 'draft' });

    const response = await request(app)
      .post('/api/v1/invoices/send')
      .set('x-test-user', USER)
      .set('x-test-role', role)
      .send({ ids: [draft.id] });

    expect(response.status).toBe(403);
    expect(invoices.all[0]?.status).toBe('draft');
  });
});

/*
 * The Invoices page's filters (30 Nov): "This month" and "Not yet issued"
 * answered 422, and "Payment" was dropped before it reached the repository.
 * Which rows they select is pinned against Mongo in
 * `invoices.list-filters.integration.test.ts`; this proves the route lets them through.
 */
describe('GET /invoices — the page’s filters reach the repository', () => {
  function list(query: Record<string, string>) {
    return request(app)
      .get('/api/v1/invoices')
      .query(query)
      .set('x-test-user', USER)
      .set('x-test-role', 'office-staff');
  }

  it.each(['this-month', 'unissued', 'last-7', 'last-30', 'last-90'])(
    'accepts Issued: %s',
    async (issuedWindow) => {
      const seen = vi.spyOn(invoices.repository, 'list');

      const response = await list({ issuedWindow });

      expect(response.status).toBe(200);
      expect((seen.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({ issuedWindow });
    },
  );

  it.each(['outstanding', 'overdue', 'paid', 'unknown'])('passes Payment: %s on', async (payment) => {
    const seen = vi.spyOn(invoices.repository, 'list');

    const response = await list({ payment, q: 'PGE-104103' });

    expect(response.status).toBe(200);
    expect((seen.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({ payment, q: 'PGE-104103' });
  });

  it('answers a payment state nobody offers with 422', async () => {
    const response = await list({ payment: 'part-paid' });

    expect(response.status).toBe(422);
  });
});
