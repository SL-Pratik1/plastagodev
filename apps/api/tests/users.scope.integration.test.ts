import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UserModel } from '../src/domains/auth/auth.model.js';
import { userRepository } from '../src/domains/users/user.repository.js';
import { ListUsersQuerySchema } from '../src/domains/users/user.schemas.js';

/**
 * Users → Staff and Customers (Matt, 16 Nov: "Customer users and staff users
 * on separate tabs/pages"), on a real database.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • The split is by the MAIN role: office roles and drivers are staff, the
 *    portal's two roles are customers — and nobody is on both tabs.
 *  • A role filter from the other tab finds nobody, rather than being ignored.
 *  • The customer page's list: one account's customer users only.
 *  • `scope` reaches the repository at all. The console has sent
 *    `scope=customers` for Operations since before this, and the old query
 *    schema dropped it — so Operations was shown every user.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_users_scope_test';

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

const CLARENDON = new mongoose.Types.ObjectId();
const DOMAINE = new mongoose.Types.ObjectId();

function person(name: string, role: string, accountId: mongoose.Types.ObjectId | null = null) {
  return {
    _id: new mongoose.Types.ObjectId(),
    name,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`,
    phoneNumber: null,
    role,
    roles: [role],
    status: 'active',
    brandIds: [],
    accountId,
    jobTitle: null,
    invitedBy: null,
    notes: '',
    lastSignedInAt: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
  };
}

beforeEach(async () => {
  if (!reachable) return;
  await UserModel.collection.deleteMany({});
  await UserModel.collection.insertMany([
    person('Ada Admin', 'super-admin'),
    person('Olly Ops', 'operations'),
    person('Dee Driver', 'driver'),
    person('Al Allocator', 'allocator'),
    person('Carla Clarendon', 'customer-administrator', CLARENDON),
    person('Sam Site', 'customer-site-supervisor', CLARENDON),
    person('Dom Domaine', 'customer-administrator', DOMAINE),
  ]);
});

const page = { page: 1, pageSize: 50, sort: 'name' };

describe('Users split into Staff and Customers', () => {
  it('lists office roles and drivers on Staff, the portal’s people on Customers', async ({
    skip,
  }) => {
    if (!reachable) skip();

    const staff = await userRepository.list({ ...page, scope: 'staff' });
    const customers = await userRepository.list({ ...page, scope: 'customers' });
    const everybody = await userRepository.list(page);

    expect(staff.data.map((row) => row.name)).toEqual([
      'Ada Admin',
      'Al Allocator',
      'Dee Driver',
      'Olly Ops',
    ]);
    expect(customers.data.map((row) => row.name)).toEqual([
      'Carla Clarendon',
      'Dom Domaine',
      'Sam Site',
    ]);
    expect(staff.meta.total + customers.meta.total).toBe(everybody.meta.total);
  });

  it('finds nobody for a role from the other tab, rather than ignoring the tab', async ({
    skip,
  }) => {
    if (!reachable) skip();

    const wrongSide = await userRepository.list({ ...page, scope: 'staff', role: 'customer-administrator' });
    const rightSide = await userRepository.list({ ...page, scope: 'staff', role: 'driver' });

    expect(wrongSide.meta.total).toBe(0);
    expect(rightSide.data.map((row) => row.name)).toEqual(['Dee Driver']);
  });

  it('gives a customer page that customer’s users only', async ({ skip }) => {
    if (!reachable) skip();

    const clarendon = await userRepository.list({
      ...page,
      scope: 'customers',
      account: CLARENDON.toHexString(),
    });

    expect(clarendon.data.map((row) => row.name)).toEqual(['Carla Clarendon', 'Sam Site']);
  });
});

describe('the users list’s address', () => {
  it('keeps the scope the console sends, and refuses one it does not know', () => {
    expect(ListUsersQuerySchema.parse({ scope: 'customers' }).scope).toBe('customers');
    expect(ListUsersQuerySchema.parse({}).scope).toBeUndefined();
    expect(ListUsersQuerySchema.safeParse({ scope: 'everyone' }).success).toBe(false);
  });
});
