import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSettingsRepository } from './helpers/fake-settings.js';

/**
 * The charge-type list (Matt, 27 Nov), over HTTP through the real
 * `createServer()`: who may add, rename, switch off and delete, and what a bad
 * request is told. The rules themselves are pinned in
 * `settings.charge-types.test.ts`; this proves the routes are wired to them
 * and gated in front of them.
 *
 * No Mongo: the settings repository is the in-memory fake.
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
      req.auth = { userId, name: 'Matthew Browne', role, roles: [role], accountId };
      next();
    },
  };
});

let settings: ReturnType<typeof createFakeSettingsRepository>;

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return settings.repository;
  },
}));

const { createServer } = await import('../src/server.js');
const app = createServer();

const USER = 'usr0000000000000000000a0';
const BASE = '/api/v1/settings/additional-services';

const skipHire = {
  label: 'Skip hire',
  kind: 'fixed',
  value: '45.00',
  requiresApproval: false,
  xeroAccountCode: '200',
  xeroItemCode: 'SKIP',
};

beforeEach(() => {
  settings = createFakeSettingsRepository();
});

function as(role: string) {
  return {
    post: (body: unknown) =>
      request(app)
        .post(BASE)
        .set('x-test-user', USER)
        .set('x-test-role', role)
        .send(body as object),
    patch: (code: string, body: unknown) =>
      request(app)
        .patch(`${BASE}/${code}`)
        .set('x-test-user', USER)
        .set('x-test-role', role)
        .send(body as object),
    active: (code: string, body: unknown) =>
      request(app)
        .put(`${BASE}/${code}/active`)
        .set('x-test-user', USER)
        .set('x-test-role', role)
        .send(body as object),
    remove: (code: string) =>
      request(app).delete(`${BASE}/${code}`).set('x-test-user', USER).set('x-test-role', role),
  };
}

describe('POST /settings/additional-services', () => {
  it.each(['super-admin', 'operations'])('lets %s add a type of their own', async (role) => {
    const response = await as(role).post(skipHire);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      code: 'custom-skip-hire',
      label: 'Skip hire',
      active: true,
      addable: true,
    });
  });

  it.each(['office-staff', 'allocator', 'driver', 'customer-administrator'])(
    'refuses %s',
    async (role) => {
      const response = await as(role).post(skipHire);
      expect(response.status).toBe(403);
      expect(settings.calls.createdServices).toEqual([]);
    },
  );

  it('refuses a duplicate name with a 409 the toast can show', async () => {
    const response = await as('super-admin').post({ ...skipHire, label: 'recycling BAGS' });

    expect(response.status).toBe(409);
    expect(response.body.error.message).toBe(
      'There\'s already a charge called "Recycling bags" — use a different name',
    );
  });

  it('answers 422 with the field and the words for an empty name and a bad price', async () => {
    const response = await as('super-admin').post({ ...skipHire, label: ' ', value: '-1' });

    expect(response.status).toBe(422);
    const fields = (response.body.error.issues as Array<{ path: string; message: string }>).map(
      (issue) => [issue.path, issue.message],
    );
    expect(fields).toEqual(
      expect.arrayContaining([
        ['body.label', 'Give the charge a name — it prints on the invoice'],
        ['body.value', 'Enter an amount like 90.00, or a percentage like 7.5'],
      ]),
    );
  });

  it('refuses a made-up code — only a built-in can be named', async () => {
    const response = await as('super-admin').post({ ...skipHire, code: 'my-own-code' });
    expect(response.status).toBe(422);
  });
});

describe('PATCH /settings/additional-services/:code (rename)', () => {
  it('renames a type', async () => {
    const response = await as('operations').patch('contamination', {
      label: 'Contamination fee',
      value: '95.00',
      requiresApproval: true,
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ code: 'contamination', label: 'Contamination fee' });
  });

  it('refuses taking the approval off a driver’s charge', async () => {
    const response = await as('super-admin').patch('futile-pickup', {
      label: 'Futile pickup',
      value: '120.00',
      requiresApproval: false,
    });

    expect(response.status).toBe(422);
    expect(response.body.error.issues[0]).toMatchObject({ path: 'requiresApproval' });
  });

  it('refuses office staff', async () => {
    const response = await as('office-staff').patch('futile-pickup', {
      label: 'Futile',
      value: '1.00',
      requiresApproval: true,
    });
    expect(response.status).toBe(403);
  });
});

describe('PUT /settings/additional-services/:code/active', () => {
  it('switches a type off and on', async () => {
    const off = await as('super-admin').active('fuel-levy-percent', { active: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ active: false, addable: false });

    const on = await as('super-admin').active('fuel-levy-percent', { active: true });
    expect(on.body).toMatchObject({ active: true, addable: true });
  });

  it('refuses switching off a built-in the system needs, with the reason', async () => {
    const response = await as('super-admin').active('contamination', { active: false });

    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/can't be switched off\. Raised by the driver/);
  });

  it.each(['office-staff', 'allocator', 'customer-administrator'])('refuses %s', async (role) => {
    const response = await as(role).active('fuel-levy-percent', { active: false });
    expect(response.status).toBe(403);
    expect(settings.calls.switchedServices).toEqual([]);
  });

  it('wants a yes or no', async () => {
    const response = await as('super-admin').active('fuel-levy-percent', { active: 'nope' });
    expect(response.status).toBe(422);
    expect(response.body.error.issues[0]).toMatchObject({
      path: 'body.active',
      message: 'Say whether the charge is on or off',
    });
  });
});

describe('DELETE /settings/additional-services/:code', () => {
  it('refuses a built-in', async () => {
    const response = await as('super-admin').remove('recycling-bags');
    expect(response.status).toBe(409);
  });

  it('deletes an unused type of the office’s own', async () => {
    await as('super-admin').post(skipHire);
    const response = await as('super-admin').remove('custom-skip-hire');
    expect(response.status).toBe(204);
  });

  it('refuses a driver', async () => {
    const response = await as('driver').remove('fuel-levy-percent');
    expect(response.status).toBe(403);
  });
});
