import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The two address routes over HTTP, through the real `createServer()`: who may
 * call them, what they refuse, and the per-user rate limit that keeps a stuck
 * client from running up the Google bill.
 *
 * Never reaches Google — the maps provider is replaced — or Mongo: the suburb
 * register is a spy.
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
      req.auth = { userId, name: 'Test Person', role, roles: [role], accountId: null };
      next();
    },
  };
});

const maps = vi.hoisted(() => ({
  name: 'google',
  suggestAddresses: vi.fn(),
  lookUpAddress: vi.fn(),
}));

vi.mock('../src/integrations/maps.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/maps.js')>();
  return { ...actual, getMapsProvider: () => maps };
});

const repository = vi.hoisted(() => ({ findBySuburb: vi.fn(), isArchived: vi.fn() }));

vi.mock('../src/domains/places/place.repository.js', () => ({ placeRepository: repository }));

// No zone has a pin, so no unlisted suburb is added automatically (7 Dec).
vi.mock('../src/domains/settings/settings.repository.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/settings/settings.repository.js')>();
  return {
    ...actual,
    settingsRepository: { ...actual.settingsRepository, activeZones: () => Promise.resolve([]) },
  };
});

const { createServer } = await import('../src/server.js');
const app = createServer();

const SESSION = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';
let user = 0;

/** A fresh user per test, so one test's requests never count towards another's limit. */
function asRole(role: string, path: string) {
  return request(app)
    .get(path)
    .set('x-test-user', `user-${String(user)}`)
    .set('x-test-role', role);
}

beforeEach(() => {
  user += 1;
  maps.suggestAddresses.mockReset().mockResolvedValue([]);
  maps.lookUpAddress.mockReset().mockResolvedValue(null);
  repository.findBySuburb.mockReset().mockResolvedValue(null);
  repository.isArchived.mockReset().mockResolvedValue(false);
});

describe('GET /lookups/addresses', () => {
  const path = `/api/v1/lookups/addresses?q=46%20Allam&session=${SESSION}`;

  it.each(['operations', 'office-staff', 'customer-administrator', 'customer-site-supervisor'])(
    'answers %s',
    async (role) => {
      const response = await asRole(role, path);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ available: true, suggestions: [] });
    },
  );

  it('refuses a driver — nothing on the driver app types an address', async () => {
    const response = await asRole('driver', path);
    expect(response.status).toBe(403);
    expect(maps.suggestAddresses).not.toHaveBeenCalled();
  });

  it('refuses anyone signed out', async () => {
    expect((await request(app).get(path)).status).toBe(401);
  });

  it('refuses fewer than 3 characters without asking Google', async () => {
    const response = await asRole(
      'operations',
      `/api/v1/lookups/addresses?q=46&session=${SESSION}`,
    );
    expect(response.status).toBe(422);
    expect(maps.suggestAddresses).not.toHaveBeenCalled();
  });

  it('refuses a request without a proper session id', async () => {
    const response = await asRole(
      'operations',
      '/api/v1/lookups/addresses?q=46%20Allam&session=abc',
    );
    expect(response.status).toBe(422);
  });

  it('stops one person after 120 lookups a minute', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 121; index += 1) {
      statuses.push((await asRole('operations', path)).status);
    }
    expect(statuses.slice(0, 120).every((status) => status === 200)).toBe(true);
    expect(statuses[120]).toBe(429);
  });
});

describe('GET /lookups/addresses/:id', () => {
  const path = `/api/v1/lookups/addresses/ChIJ46?session=${SESSION}`;

  it('returns the address, with no suburb when it is not serviced', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({
      addressLine: '22 Main Road',
      suburb: 'Edgeworth',
      postcode: '2285',
      state: 'NSW',
    });

    const response = await asRole('customer-site-supervisor', path);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      addressLine: '22 Main Road',
      suburb: 'Edgeworth',
      postcode: '2285',
      state: 'NSW',
      place: null,
      outOfArea: false,
    });
  });

  it('says 404 when the address cannot be looked up', async () => {
    const response = await asRole('operations', path);
    expect(response.status).toBe(404);
  });

  // Matt, 7 Dec: only a booking form may have a suburb added — and says so in words.
  it('refuses a forBooking flag that is not a yes or a no', async () => {
    const response = await asRole('operations', `${path}&forBooking=perhaps`);
    expect(response.status).toBe(422);
    expect(maps.lookUpAddress).not.toHaveBeenCalled();
  });

  // A malformed id in the PATH is "nothing here" (see `validate`), and Google is never asked.
  it('refuses an id that is not Google’s shape', async () => {
    const response = await asRole(
      'operations',
      `/api/v1/lookups/addresses/not%20an%3Cid%3E?session=${SESSION}`,
    );
    expect(response.status).toBe(404);
    expect(maps.lookUpAddress).not.toHaveBeenCalled();
  });

  it('refuses a driver', async () => {
    expect((await asRole('driver', path)).status).toBe(403);
  });
});
