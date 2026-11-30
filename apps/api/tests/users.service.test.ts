import type { Role, UserDraft } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from './helpers/fake-brands.js';
import {
  clearOutbound,
  makeFakeNotificationRepository,
  providerFailure,
  recordingProviders,
  sendLog,
  sentMessages,
} from './helpers/fake-outbound.js';

/**
 * User administration (M1.5).
 *
 * ── What is actually under test ────────────────────────────────────
 * Three rules the database cannot express.
 *
 * The one that matters most is the LAST-ADMIN guard: suspending or demoting the
 * only remaining super-admin locks everybody out of user administration, and the
 * only recovery is somebody editing the database by hand.
 *
 * Then scoping — a customer role without an account sees nothing, and one with
 * the wrong account sees somebody else's work — and the fact that a user is
 * never deleted, because their name is frozen onto everything they did.
 */

let created: Array<Record<string, unknown>> = [];
let updated: Array<Record<string, unknown>> = [];
let statusChanges: Array<{ id: string; status: string }> = [];
let listQueries: Array<Record<string, unknown>> = [];

/** What the repository reports back. Set per test. */
let stored: Record<string, unknown> | null = null;
let identifierTaken = false;
let otherActiveAdmins = 1;
let accountFound = true;

vi.mock('../src/domains/users/user.repository.js', () => ({
  userRepository: {
    list: (query: Record<string, unknown>) => {
      listQueries.push(query);
      return Promise.resolve({
        data: [],
        meta: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      });
    },
    findById: () => Promise.resolve(stored),
    identifierTaken: () => Promise.resolve(identifierTaken),
    create: (input: Record<string, unknown>) => {
      created.push(input);
      return Promise.resolve('usr-new');
    },
    update: (id: string, input: Record<string, unknown>) => {
      updated.push({ id, ...input });
      return Promise.resolve(true);
    },
    setStatus: (id: string, status: string) => {
      statusChanges.push({ id, status });
      return Promise.resolve(true);
    },
    countActiveWithRole: () => Promise.resolve(otherActiveAdmins),
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: () =>
      Promise.resolve(accountFound ? { id: 'acc1', name: 'Clarendon Homes' } : null),
  },
}));

/*
 * Office staff are invited to SET A PASSWORD (2 Nov); the link itself is the
 * password service's, tested on its own. Here it only has to exist.
 */
const passwordLinksSentFor: string[] = [];
vi.mock('../src/domains/auth/password.service.js', () => ({
  passwordService: {
    invitationLink: () =>
      Promise.resolve({ url: 'https://erp.test/auth/set-password#invitation-secret', hours: 72 }),
    sendLinkFor: (id: string) => {
      passwordLinksSentFor.push(id);
      return Promise.resolve({ sentTo: 's•••@plastago.com.au' });
    },
  },
}));

/*
 * Brands are records now (2 Nov), so a user's brands are checked against the
 * brands that exist AND trade. PlastaGo and EasyLift trade; BrickGo is archived.
 */
vi.mock('../src/domains/auth/auth.repository.js', async () => {
  const { BRAND } = await import('./helpers/fake-brands.js');
  const trading = new Set<string>([BRAND.plastago, BRAND.easylift]);
  return {
    authRepository: {
      brandsExist: (ids: readonly string[]) => Promise.resolve(ids.every((id) => trading.has(id))),
    },
  };
});

/*
 * M1.5 — creating a user now SENDS them their way in, and the send is logged.
 * The log is faked like every other repository — the real one would buffer a
 * write against a MongoDB that is not there and time out. The real
 * `outboundService` is left in place, because which channel it picks is part of
 * what this suite is testing.
 */
vi.mock('../src/domains/notifications/notification.repository.js', () => ({
  notificationRepository: makeFakeNotificationRepository(),
}));

const { userService } = await import('../src/domains/users/user.service.js');
const { setMessagingProvidersForTests } = await import('../src/integrations/messaging.js');

const SUPER = {
  userId: 'usr0000000000000000000m1',
  name: 'Matthew Browne',
  roles: ['super-admin'] as Role[],
};

const OPERATIONS = {
  userId: 'usr0000000000000000000o1',
  name: 'Renee Alvarez',
  roles: ['operations'] as Role[],
};

const OFFICE = {
  userId: 'usr0000000000000000000f1',
  name: 'Priya Raman',
  roles: ['office-staff'] as Role[],
};

const TARGET = 'a'.repeat(24);

function user(overrides: Record<string, unknown> = {}) {
  return {
    id: TARGET,
    name: 'Dean Kelly',
    email: 'dean@plastago.com.au',
    mobile: null,
    role: 'allocator',
    roles: ['allocator'],
    status: 'active',
    brandIds: [BRAND.plastago],
    accountId: null,
    accountName: null,
    lastSignedInAt: '2026-09-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    jobTitle: 'Driver Manager',
    invitedBy: 'Matthew Browne',
    notes: '',
    devices: [],
    recentSignIns: [],
    ...overrides,
  };
}

function draft(overrides: Partial<UserDraft> = {}): UserDraft {
  return {
    name: 'Sam Farrar',
    email: 'sam@plastago.com.au',
    mobile: '',
    role: 'office-staff',
    additionalRoles: [],
    jobTitle: 'Office Administrator',
    brandIds: [BRAND.plastago],
    accountId: null,
    notes: '',
    ...overrides,
  };
}

beforeEach(() => {
  created = [];
  updated = [];
  statusChanges = [];
  listQueries = [];
  stored = user();
  identifierTaken = false;
  otherActiveAdmins = 1;
  accountFound = true;
  clearOutbound();
  setMessagingProvidersForTests(recordingProviders());
});

describe('who may administer users', () => {
  it('lets a super-admin in', async () => {
    await expect(userService.list({ page: 1, pageSize: 20 }, SUPER)).resolves.toBeDefined();
  });

  it('lets operations in', async () => {
    await expect(userService.list({ page: 1, pageSize: 20 }, OPERATIONS)).resolves.toBeDefined();
  });

  /* A driver has no business knowing the office roster. */
  it('keeps office staff out', async () => {
    await expect(userService.list({ page: 1, pageSize: 20 }, OFFICE)).rejects.toMatchObject({
      status: 403,
    });
  });

  /*
   * Operations administers users, but handing out the role that can remove your
   * own is a different power.
   */
  it('refuses operations granting super-admin', async () => {
    await expect(
      userService.create(draft({ role: 'super-admin' }), OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });

    expect(created).toHaveLength(0);
  });

  it('allows a super-admin to grant it', async () => {
    await expect(userService.create(draft({ role: 'super-admin' }), SUPER)).resolves.toBeDefined();
  });
});

/*
 * Operations onboards customers and does not administer the office (the web's
 * `users:manage-customers`). Found in QA, 26 Nov: the screen narrowed, the API
 * did not — operations could list staff, invite an office account and change
 * a staff member's role through it.
 */
describe('operations manages customer users only', () => {
  const customerDraft = () =>
    draft({
      role: 'customer-administrator',
      accountId: 'b'.repeat(24),
      email: 'pm@builder.com.au',
    });

  it('lists customer users only, whatever scope it asks for', async () => {
    await userService.list({ page: 1, pageSize: 20, scope: 'staff' }, OPERATIONS);
    await userService.list({ page: 1, pageSize: 20 }, OPERATIONS);
    expect(listQueries.map((query) => query.scope)).toEqual(['customers', 'customers']);
  });

  it('leaves the super-admin list alone', async () => {
    await userService.list({ page: 1, pageSize: 20, scope: 'staff' }, SUPER);
    expect(listQueries[0]?.scope).toBe('staff');
  });

  it('refuses to invite a member of staff', async () => {
    await expect(
      userService.create(draft({ role: 'office-staff' }), OPERATIONS),
    ).rejects.toMatchObject({
      status: 403,
    });
    expect(created).toHaveLength(0);
  });

  it('invites a customer user', async () => {
    await expect(userService.create(customerDraft(), OPERATIONS)).resolves.toBeDefined();
    expect(created).toHaveLength(1);
  });

  it('refuses to edit a member of staff', async () => {
    stored = user({ role: 'office-staff', roles: ['office-staff'] });
    await expect(
      userService.update(TARGET, draft({ role: 'operations' }), OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    expect(updated).toHaveLength(0);
  });

  it('refuses to turn a customer user into staff', async () => {
    stored = user({
      role: 'customer-administrator',
      roles: ['customer-administrator'],
      accountId: 'b'.repeat(24),
    });
    await expect(
      userService.update(TARGET, draft({ role: 'office-staff' }), OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    expect(updated).toHaveLength(0);
  });

  it('edits a customer user', async () => {
    stored = user({
      role: 'customer-administrator',
      roles: ['customer-administrator'],
      accountId: 'b'.repeat(24),
    });
    await expect(userService.update(TARGET, customerDraft(), OPERATIONS)).resolves.toBeDefined();
    expect(updated).toHaveLength(1);
  });

  it('refuses to suspend, re-invite or send a password link to staff', async () => {
    stored = user({ role: 'office-staff', roles: ['office-staff'], lastSignedInAt: null });
    await expect(userService.setStatus(TARGET, 'suspended', OPERATIONS)).rejects.toMatchObject({
      status: 403,
    });
    await expect(userService.resendInvite(TARGET, OPERATIONS)).rejects.toMatchObject({
      status: 403,
    });
    await expect(userService.sendPasswordLink(TARGET, OPERATIONS)).rejects.toMatchObject({
      status: 403,
    });
    expect(statusChanges).toHaveLength(0);
  });

  it('suspends a customer user', async () => {
    stored = user({
      role: 'customer-site-supervisor',
      roles: ['customer-site-supervisor'],
      accountId: 'b'.repeat(24),
    });
    await expect(userService.setStatus(TARGET, 'suspended', OPERATIONS)).resolves.toBeDefined();
    expect(statusChanges).toEqual([{ id: TARGET, status: 'suspended' }]);
  });
});

describe('⚠️ the last-admin guard', () => {
  /*
   * The rule this file exists for. Locking everybody out of user administration
   * has no in-product recovery — it needs somebody editing the database.
   */
  it('refuses to suspend the only active super-admin', async () => {
    stored = user({ roles: ['super-admin'], role: 'super-admin' });
    otherActiveAdmins = 0;

    await expect(userService.setStatus(TARGET, 'suspended', SUPER)).rejects.toMatchObject({
      status: 409,
    });

    expect(statusChanges).toHaveLength(0);
  });

  it('allows it when another active super-admin remains', async () => {
    stored = user({ roles: ['super-admin'], role: 'super-admin' });
    otherActiveAdmins = 1;

    await expect(userService.setStatus(TARGET, 'suspended', SUPER)).resolves.toBeDefined();
  });

  /* The same guard on the ROLE path — demoting is as fatal as suspending. */
  it('refuses to demote the only active super-admin', async () => {
    stored = user({ roles: ['super-admin'], role: 'super-admin' });
    otherActiveAdmins = 0;

    await expect(
      userService.update(TARGET, draft({ role: 'office-staff' }), SUPER),
    ).rejects.toMatchObject({ status: 409 });

    expect(updated).toHaveLength(0);
  });

  it('allows an edit that keeps the role', async () => {
    stored = user({ roles: ['super-admin'], role: 'super-admin' });
    otherActiveAdmins = 0;

    // Not a demotion — the guard must not fire on an unrelated change.
    await expect(
      userService.update(TARGET, draft({ role: 'super-admin', jobTitle: 'Director' }), SUPER),
    ).resolves.toBeDefined();
  });

  it('refuses to suspend your own login', async () => {
    stored = user({ id: SUPER.userId });

    await expect(userService.setStatus(SUPER.userId, 'suspended', SUPER)).rejects.toMatchObject({
      status: 409,
    });
  });
});

describe('customer roles must carry an account', () => {
  /*
   * ⚠️ The portal's whole boundary is this field. Without it a supervisor sees
   * nothing; with the wrong one they see somebody else's work.
   */
  it('refuses a supervisor with no account', async () => {
    await expect(
      userService.create(
        draft({ role: 'customer-site-supervisor', accountId: null, mobile: '0400111222' }),
        SUPER,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('refuses an office role WITH an account', async () => {
    await expect(
      userService.create(draft({ role: 'office-staff', accountId: 'acc1' }), SUPER),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('refuses an account that does not exist', async () => {
    accountFound = false;

    await expect(
      userService.create(
        draft({ role: 'customer-administrator', accountId: 'acc-missing' }),
        SUPER,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  /*
   * An office view is unscoped and wins everywhere, so the account would
   * silently stop meaning anything.
   */
  it('refuses mixing a customer role with an office one', async () => {
    await expect(
      userService.create(
        draft({
          role: 'customer-administrator',
          additionalRoles: ['office-staff'],
          accountId: 'acc1',
        }),
        SUPER,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('accepts a customer administrator with an account', async () => {
    await expect(
      userService.create(draft({ role: 'customer-administrator', accountId: 'acc1' }), SUPER),
    ).resolves.toBeDefined();
  });
});

describe('identifiers', () => {
  it('accepts an email with no mobile', async () => {
    await userService.create(draft({ mobile: '' }), SUPER);

    expect(created[0]).toMatchObject({ email: 'sam@plastago.com.au', mobile: null });
  });

  /* Most site supervisors have a phone and no work email (§9). */
  it('accepts a mobile with no email', async () => {
    await userService.create(
      draft({ email: '', mobile: '0400111222', role: 'driver' }),
      SUPER,
    );

    expect(created[0]).toMatchObject({ mobile: '0400111222', email: null });
  });

  it('refuses neither', async () => {
    await expect(
      userService.create(draft({ email: '', mobile: '' }), SUPER),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('refuses an identifier somebody else already has', async () => {
    identifierTaken = true;

    await expect(userService.create(draft(), SUPER)).rejects.toMatchObject({ status: 409 });
    expect(created).toHaveLength(0);
  });

  it('lowercases the email so one person cannot have two logins', async () => {
    await userService.create(draft({ email: 'Sam@PlastaGo.com.AU' }), SUPER);

    expect(created[0]?.email).toBe('sam@plastago.com.au');
  });
});

describe('roles', () => {
  /* Matt, 27:01 — an allocator who covers a driver's shift holds both. */
  it('keeps the main role and merges the extras', async () => {
    await userService.create(
      draft({ role: 'allocator', additionalRoles: ['driver'] }),
      SUPER,
    );

    expect(created[0]?.role).toBe('allocator');
    expect(created[0]?.roles).toEqual(['allocator', 'driver']);
  });

  it('does not duplicate a role listed twice', async () => {
    await userService.create(
      draft({ role: 'allocator', additionalRoles: ['allocator'] }),
      SUPER,
    );

    expect(created[0]?.roles).toEqual(['allocator']);
  });
});

describe('creating and inviting', () => {
  /*
   * Somebody who has never signed in has not proved they can be reached. An
   * active-looking row hides the invitations that silently failed.
   */
  it('never creates a user as active', async () => {
    await userService.create(draft(), SUPER);

    // The service passes no status; the repository forces `invited`.
    expect(created[0]).not.toHaveProperty('status');
  });

  it('records who invited them', async () => {
    await userService.create(draft(), SUPER);

    expect(created[0]?.invitedBy).toBe('Matthew Browne');
  });

  it('re-invites somebody who has never signed in', async () => {
    stored = user({ status: 'invited', lastSignedInAt: null });

    await expect(userService.resendInvite(TARGET, SUPER)).resolves.toMatchObject({
      outcome: 'sent',
    });
  });

  /*
   * A sign-in link nobody asked for is indistinguishable from phishing, from
   * the recipient's point of view.
   */
  it('refuses to re-invite somebody who has already signed in', async () => {
    stored = user({ lastSignedInAt: '2026-09-01T00:00:00.000Z' });

    await expect(userService.resendInvite(TARGET, SUPER)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses to re-invite a suspended user', async () => {
    stored = user({ status: 'suspended', lastSignedInAt: null });

    await expect(userService.resendInvite(TARGET, SUPER)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses to re-invite somebody with no way to reach them', async () => {
    stored = user({ email: null, mobile: null, lastSignedInAt: null });

    await expect(userService.resendInvite(TARGET, SUPER)).rejects.toMatchObject({ status: 409 });
  });
});

/**
 * The invitation itself (M1.5 · M8.4).
 *
 * Until this existed, "Invitation sent" was a toast over a log line: the user
 * was created and nobody was ever told. These tests are about the message
 * actually leaving, and about the office being told the truth when it does not.
 */
describe('the invitation message', () => {
  it('emails somebody who has an email address', async () => {
    stored = user({ id: 'usr-new', name: 'Sam Farrar', email: 'sam@plastago.com.au', mobile: null });

    const result = await userService.create(draft(), SUPER);

    expect(result.invitation).toMatchObject({ outcome: 'sent', channel: 'email' });
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.to).toBe('sam@plastago.com.au');
  });

  /*
   * Staff create their own password (Matt, 2 Nov; the user's choice, 3 Nov):
   * the invitation is a set-password link, never a password, and never "we
   * will send you a code" — a code alone opens no console.
   */
  it('invites office staff to set their own password', async () => {
    stored = user({ id: 'usr-new', name: 'Sam Farrar', email: 'sam@plastago.com.au', mobile: null });

    await userService.create(draft(), SUPER);

    expect(sentMessages[0]?.subject).toContain('console access is ready');
    expect(sentMessages[0]?.body).toContain('https://erp.test/auth/set-password#invitation-secret');
    expect(sentMessages[0]?.body).not.toContain('6-digit code we will send');
  });

  it('refuses office staff with no email — it is how they sign in', async () => {
    await expect(
      userService.create(draft({ email: '', mobile: '0400111222' }), SUPER),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'email' }] });
  });

  it('sends a member of staff a password link — never the password', async () => {
    const result = await userService.sendPasswordLink('usr-1', SUPER);

    expect(result).toEqual({ sentTo: 's•••@plastago.com.au' });
    expect(passwordLinksSentFor).toEqual(['usr-1']);
  });

  /*
   * ⚠️ The case the product would otherwise be unusable for. §9 makes drivers
   * and site supervisors SMS-first on purpose — "a driver on a building site
   * has no email to check" — so an email-only invitation reaches nobody who
   * actually works on site.
   */
  it('texts somebody who has no email', async () => {
    stored = user({ id: 'usr-new', name: 'Troy Holm', email: null, mobile: '0455112233', role: 'driver' });

    const result = await userService.create(
      draft({ email: '', mobile: '0455112233', role: 'driver' }),
      SUPER,
    );

    expect(result.invitation).toMatchObject({ outcome: 'sent', channel: 'sms' });
    expect(sentMessages[0]?.channel).toBe('sms');
  });

  /** The link is what makes it tappable from a building site (§13.2). */
  it('carries a sign-in link and no code', async () => {
    stored = user({ id: 'usr-new', email: null, mobile: '0455112233' });

    await userService.create(draft({ email: '', mobile: '0455112233', role: 'driver' }), SUPER);

    expect(sentMessages[0]?.body).toContain('/auth/sign-in');
    // A message carrying a code would train people to trust codes that arrive
    // unasked — see the rules in `notice-messages.ts`.
    expect(sentMessages[0]?.body).not.toMatch(/\b[0-9]{6}\b/);
  });

  /**
   * ⚠️ The account must survive a mail outage.
   *
   * Losing the user because a provider was unreachable would mean nobody can be
   * onboarded while the mail server is down — and the office would have no idea
   * why. The row stands, the failure is reported, and Resend is the recovery.
   */
  it('still creates the user when the send fails', async () => {
    providerFailure.message = 'smtp unavailable';
    stored = user({ id: 'usr-new' });

    const result = await userService.create(draft(), SUPER);

    expect(created).toHaveLength(1);
    expect(result.invitation).toMatchObject({ outcome: 'failed', detail: 'smtp unavailable' });
    // Recorded as failed, so it can be retried rather than looking sent.
    expect(sendLog.at(-1)).toMatchObject({ outcome: 'failed' });
  });

  /** A reminder sent twice is worse than one sent late. */
  it('does not send the same invitation twice', async () => {
    stored = user({ id: 'usr-new' });

    await userService.create(draft(), SUPER);
    const second = await userService.create(draft(), SUPER);

    expect(second.invitation.outcome).toBe('duplicate');
    expect(sentMessages).toHaveLength(1);
  });

  /*
   * ...but the office overrules that guard. Somebody clicking Resend has
   * already decided the first attempt did not land.
   */
  it('sends again when the office asks', async () => {
    stored = user({ id: 'usr-new' });
    await userService.create(draft(), SUPER);

    stored = user({ id: 'usr-new', status: 'invited', lastSignedInAt: null });
    const result = await userService.resendInvite('usr-new', SUPER);

    expect(result.outcome).toBe('sent');
    expect(sentMessages).toHaveLength(2);
  });
});

describe('status changes', () => {
  it('suspends and reactivates', async () => {
    await userService.setStatus(TARGET, 'suspended', SUPER);

    expect(statusChanges[0]).toEqual({ id: TARGET, status: 'suspended' });
  });

  it('says so when the status is already what was asked for', async () => {
    stored = user({ status: 'active' });

    await expect(userService.setStatus(TARGET, 'active', SUPER)).rejects.toMatchObject({
      status: 409,
    });
  });

  /*
   * ⚠️ `status` is not reachable from the edit path. Folding them together
   * would let a routine correction suspend somebody by accident.
   */
  it('does not change status through an edit', async () => {
    await userService.update(TARGET, draft({ jobTitle: 'New title' }), SUPER);

    expect(updated[0]).not.toHaveProperty('status');
    expect(statusChanges).toHaveLength(0);
  });

  it('404s a user who does not exist', async () => {
    stored = null;

    await expect(userService.setStatus(TARGET, 'suspended', SUPER)).rejects.toMatchObject({
      status: 404,
    });
  });
});
