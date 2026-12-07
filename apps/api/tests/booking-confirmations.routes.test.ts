import { DEFAULT_BOOKING_CONFIRMATIONS } from '@plastago/shared';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Confirm before you book" (client, 7 Dec) over HTTP, through the real
 * `createServer()`: that both routers are mounted where the screens call
 * them, who each one lets in, and what a bad edit is told. The rules
 * themselves are pinned in `booking-confirmations.service.test.ts`.
 *
 * No Mongo: the repository, the charge lookup and the terms check are doubles.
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

const store = vi.hoisted(() => ({
  row: null as null | { text: Record<string, string | null>; updatedBy: string; updatedAt: Date },
  termsPending: false,
}));

vi.mock('../src/domains/booking-confirmations/booking-confirmation.repository.js', () => ({
  bookingConfirmationRepository: {
    read: () => Promise.resolve(store.row),
    save: (text: Record<string, string | null>, by: { name: string }) => {
      store.row = { text, updatedBy: by.name, updatedAt: new Date('2026-12-07T01:00:00Z') };
      return Promise.resolve();
    },
    accountRateCardId: () => Promise.resolve('card00000000000000000001'),
  },
}));

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    findAdditionalServiceForCard: (code: string, rateCardId: string | null) =>
      Promise.resolve({
        code,
        kind: 'fixed',
        active: true,
        // The customer's card has its own futile price; the standard is $120.
        value: code === 'futile-pickup' ? (rateCardId === null ? '120.00' : '110.00') : '90.00',
      }),
  },
}));

vi.mock('../src/domains/terms/terms.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/domains/terms/terms.service.js')>();
  return {
    ...actual,
    termsService: {
      ...actual.termsService,
      pendingFor: () => Promise.resolve(store.termsPending),
    },
  };
});

const { createServer } = await import('../src/server.js');
const app = createServer();

const USER = 'usr0000000000000000000a0';
const SETTINGS = '/api/v1/settings/booking-confirmations';
const PORTAL = '/api/v1/portal/booking-confirmations';

beforeEach(() => {
  store.row = null;
  store.termsPending = false;
});

function as(role: string) {
  const set = (call: request.Test) => call.set('x-test-user', USER).set('x-test-role', role);
  return {
    get: (path: string) => set(request(app).get(path)),
    put: (body: unknown) => set(request(app).put(SETTINGS)).send(body as object),
    remove: () => set(request(app).delete(SETTINGS)),
  };
}

describe('/settings/booking-confirmations', () => {
  it('lets a super admin read, save and reset the wording', async () => {
    const read = await as('super-admin').get(SETTINGS);
    expect(read.status).toBe(200);
    expect(read.body.current).toEqual(DEFAULT_BOOKING_CONFIRMATIONS);
    expect(read.body.standardFees).toEqual({ futileFee: '120.00', contaminationFee: '90.00' });

    const saved = await as('super-admin').put({
      ...DEFAULT_BOOKING_CONFIRMATIONS,
      title: '  Before you book ',
    });
    expect(saved.status).toBe(200);
    expect(saved.body.current.title).toBe('Before you book');
    expect(saved.body.customised.title).toBe(true);
    expect(saved.body.updatedBy).toBe('Matthew Browne');

    const reset = await as('super-admin').remove();
    expect(reset.status).toBe(200);
    expect(reset.body.isDefault).toBe(true);
  });

  it.each(['operations', 'office-staff', 'allocator', 'customer-administrator', 'driver'])(
    'turns %s away from every route',
    async (role) => {
      expect((await as(role).get(SETTINGS)).status).toBe(403);
      expect((await as(role).put(DEFAULT_BOOKING_CONFIRMATIONS)).status).toBe(403);
      expect((await as(role).remove()).status).toBe(403);
      expect(store.row).toBeNull();
    },
  );

  it('needs a sign-in', async () => {
    expect((await request(app).get(SETTINGS)).status).toBe(401);
  });

  it('refuses an unknown placeholder with a 422 against its field', async () => {
    const response = await as('super-admin').put({
      ...DEFAULT_BOOKING_CONFIRMATIONS,
      readyHint: 'Or pay {fee}',
    });
    expect(response.status).toBe(422);
    expect(response.body.error.issues).toEqual([
      {
        path: 'body.readyHint',
        message:
          '{fee} is not something this box can fill in — use {futileFee} or {contaminationFee}',
      },
    ]);
    expect(store.row).toBeNull();
  });

  it('refuses a body missing a piece', async () => {
    const { cleanHint: _left, ...missing } = DEFAULT_BOOKING_CONFIRMATIONS;
    const response = await as('super-admin').put(missing);
    expect(response.status).toBe(422);
    expect(response.body.error.issues[0].path).toBe('body.cleanHint');
  });
});

describe('/portal/booking-confirmations', () => {
  it.each(['customer-administrator', 'customer-site-supervisor'])(
    'gives a %s the box with their own card’s fees',
    async (role) => {
      const response = await as(role).get(PORTAL);
      expect(response.status).toBe(200);
      expect(response.body.intro).toContain('a $110 futile fee applies.');
      expect(response.body.futileFee).toBe('110.00');
      expect(response.body.futileFeeDisplay).toBe('$110');
      expect(response.body.contaminationFeeDisplay).toBe('$90');
    },
  );

  it('gives the office the standard prices', async () => {
    const response = await as('office-staff').get(PORTAL);
    expect(response.status).toBe(200);
    expect(response.body.futileFeeDisplay).toBe('$120');
  });

  it('turns a driver away', async () => {
    expect((await as('driver').get(PORTAL)).status).toBe(403);
  });

  it('sends a customer administrator who still has to sign the terms to sign first', async () => {
    store.termsPending = true;
    expect((await as('customer-administrator').get(PORTAL)).status).toBe(403);
  });

  it('leaves the rest of the portal behind its own gate', async () => {
    // The office reaches this one route, not `/portal/*`.
    expect((await as('office-staff').get('/api/v1/portal/scope')).status).toBe(403);
  });
});
