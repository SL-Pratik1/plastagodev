import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Customer ↔ Xero contact links (27 Nov), over HTTP through the real
 * `createServer()`: the routes reach the three finance roles and nobody else,
 * bad input is answered in words, and mounting them ahead of the Super Admin
 * gate did not open the connection's own routes to the office.
 *
 * No Mongo and no Xero: the repository is an in-memory double and Xero is
 * "not configured", which is enough to prove the wiring — the rules are pinned
 * in xero.contact-link.test.ts.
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
      const role = req.get('x-test-role') ?? 'office-staff';
      const accountId = role.startsWith('customer-') ? '6b0000000000000000000a01' : null;
      req.auth = { userId, name: 'Ruby Office', role, roles: [role], accountId };
      next();
    },
  };
});

const MONTANA = '6b0000000000000000000a01';
let linked = false;

vi.mock('../src/domains/xero/xero.repository.js', async () => {
  const actual = await vi.importActual<typeof import('../src/domains/xero/xero.repository.js')>(
    '../src/domains/xero/xero.repository.js',
  );
  return {
    linkStateOf: actual.linkStateOf,
    xeroRepository: {
      findConnection: () => Promise.resolve(null),
      findSetting: () => Promise.resolve(null),
      findLinkableAccount: (id: string) =>
        Promise.resolve(
          id === MONTANA ? { id, code: 'MON001', name: 'Montana Homes', status: 'active' } : null,
        ),
      findContactLink: () =>
        Promise.resolve(
          linked
            ? {
                accountId: MONTANA,
                contactId: '5b96e86b-418e-48e8-8949-308c14aec278',
                contactName: 'Western Star Civil and Construction',
                tenantId: 't1',
                tenantName: 'PlastaGo Pty Ltd',
                source: 'manual',
                linkedByName: 'Ruby Office',
                linkedAt: new Date('2026-11-27T00:00:00Z'),
                problem: null,
              }
            : null,
        ),
      deleteContactLink: () => {
        const was = linked;
        linked = false;
        return Promise.resolve(was);
      },
      linkSummary: () => Promise.resolve({ active: 3, notLinked: 2, needsRelink: 0 }),
    },
  };
});

/* Xero "not configured", whatever the machine's .env says. */
vi.mock('../src/integrations/xero.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/integrations/xero.js');
  return {
    ...actual,
    xeroClient: {
      ...(actual.xeroClient as Record<string, unknown>),
      get enabled() {
        return false;
      },
    },
  };
});

const { createServer } = await import('../src/server.js');
const app = createServer();

const USER = '6aa25516f406854d6538653e';

function as(role: string) {
  return {
    get: (path: string) =>
      request(app).get(`/api/v1/xero${path}`).set('x-test-user', USER).set('x-test-role', role),
    put: (path: string, body: unknown) =>
      request(app)
        .put(`/api/v1/xero${path}`)
        .set('x-test-user', USER)
        .set('x-test-role', role)
        .send(body as object),
    delete: (path: string) =>
      request(app).delete(`/api/v1/xero${path}`).set('x-test-user', USER).set('x-test-role', role),
  };
}

beforeEach(() => {
  linked = false;
});

describe('who reaches the link routes', () => {
  for (const role of ['super-admin', 'operations', 'office-staff']) {
    it(`lets ${role} read a customer's link and the banner counts`, async () => {
      const link = await as(role).get(`/accounts/${MONTANA}/contact`);
      expect(link.status).toBe(200);
      expect(link.body).toMatchObject({ accountName: 'Montana Homes', state: 'not-linked' });

      const summary = await as(role).get('/contact-links/summary');
      expect(summary.status).toBe(200);
      expect(summary.body).toMatchObject({ activeCustomers: 3, notLinked: 2 });
    });
  }

  for (const role of [
    'allocator',
    'driver',
    'customer-administrator',
    'customer-site-supervisor',
  ]) {
    it(`refuses ${role} on every link route`, async () => {
      const responses = await Promise.all([
        as(role).get('/contacts?search=western'),
        as(role).get('/contact-links/summary'),
        as(role).get(`/accounts/${MONTANA}/contact`),
        as(role).put(`/accounts/${MONTANA}/contact`, {
          contactId: '5b96e86b-418e-48e8-8949-308c14aec278',
        }),
        as(role).delete(`/accounts/${MONTANA}/contact`),
      ]);
      expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403, 403]);
    });
  }

  it('still keeps the connection itself Super Admin only', async () => {
    const status = await as('office-staff').get('/status');
    expect(status.status).toBe(403);
    const connect = await request(app)
      .post('/api/v1/xero/connect')
      .set('x-test-user', USER)
      .set('x-test-role', 'operations');
    expect(connect.status).toBe(403);
  });

  it('refuses a signed-out caller', async () => {
    const response = await request(app).get(`/api/v1/xero/accounts/${MONTANA}/contact`);
    expect(response.status).toBe(401);
  });
});

describe('what a bad request is told', () => {
  it('names a malformed contact id in words', async () => {
    const response = await as('office-staff').put(`/accounts/${MONTANA}/contact`, {
      contactId: 'Western Star',
    });

    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain(
      'That is not a Xero contact id. Pick the contact from the list.',
    );
  });

  it('answers a malformed customer id as "not found"', async () => {
    const response = await as('office-staff').get('/accounts/not-an-id/contact');
    expect(response.status).toBe(404);
  });

  it('answers an unknown customer as "not found"', async () => {
    const response = await as('office-staff').get('/accounts/6b0000000000000000000fff/contact');
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).toContain('That customer could not be found');
  });

  it('refuses a search longer than 100 characters', async () => {
    const response = await as('office-staff').get(`/contacts?search=${'x'.repeat(101)}`);
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain('Search for at most 100 characters');
  });

  it('says Xero is not set up rather than failing blind', async () => {
    const response = await as('office-staff').get('/contacts');
    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).toContain('Xero isn’t set up on this environment');
  });

  it('unlinks over HTTP, and refuses a second unlink with a reason', async () => {
    linked = true;
    const first = await as('operations').delete(`/accounts/${MONTANA}/contact`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ state: 'not-linked', link: null });

    const second = await as('operations').delete(`/accounts/${MONTANA}/contact`);
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.body)).toContain('nothing to unlink');
  });
});
