import { hashPassword } from 'better-auth/crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role, UserStatus } from '@plastago/shared';
import { AUTH_REASON_PATH, type AuthReason } from '../src/lib/auth-error.js';

/**
 * Office staff passwords (Matt, 2 Nov) — the rules, on in-memory fakes with
 * the REAL scrypt hashing (a password test that does not hash proves little).
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • One answer for every failure — unknown address, customer, wrong password,
 *    locked — so the public sign-in confirms nothing about who is staff.
 *  • Five wrong in a row lock the account, the owner is told ONCE, and a lock
 *    holds even against the right password.
 *  • A link sets one password, once; the password ends every session and
 *    forgets every trusted PC, and is never the person's own email.
 *  • Staff create their own: the office sends a LINK, never a password.
 */

interface FakeUser {
  id: string;
  name: string;
  email: string | null;
  mobile: string | null;
  role: Role;
  roles: Role[];
  status: UserStatus;
  jobTitle: string | null;
  brandIds: string[];
  accountId: string | null;
  lastSignedInAt: string | null;
}

let users: FakeUser[] = [];
let credentials: Map<
  string,
  { passwordHash: string; passwordSetAt: Date; failedAttempts: number; lockedUntil: Date | null }
>;
let links: Array<{
  id: string;
  userId: string;
  tokenHash: string;
  purpose: 'set' | 'reset';
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}>;
let devices: Array<{ id: string; userId: string; tokenHash: string; expiresAt: Date }>;
let emails: Array<{ to: string; subject: string; text: string }>;
let signIns: string[];
let sessionsEndedFor: string[];
let secondFactorFor: string[];
let trustedSignInFor: string[];

vi.mock('../src/domains/auth/auth.repository.js', () => ({
  authRepository: {
    findUserByEmail: (email: string) =>
      Promise.resolve(users.find((u) => u.email === email) ?? null),
    findUserById: (id: string) => Promise.resolve(users.find((u) => u.id === id) ?? null),
    deleteSessionsForUser: (userId: string) => {
      sessionsEndedFor.push(userId);
      return Promise.resolve(2);
    },
  },
}));

vi.mock('../src/domains/auth/auth.service.js', () => ({
  authService: {
    issueSecondFactor: (user: FakeUser) => {
      secondFactorFor.push(user.id);
      return Promise.resolve({
        challengeId: 'chal1',
        channel: 'email',
        sentTo: 'r•••',
        purpose: 'second-factor',
      });
    },
    signInTrusted: (user: FakeUser) => {
      trustedSignInFor.push(user.id);
      return Promise.resolve({ session: { user: { id: user.id } }, setCookie: ['session=1'] });
    },
  },
  noteSignIn: (_who: unknown, outcome: string) => {
    signIns.push(outcome);
    return Promise.resolve();
  },
}));

vi.mock('../src/domains/auth/password.repository.js', () => ({
  passwordRepository: {
    findCredential: (userId: string) => Promise.resolve(credentials.get(userId) ?? null),
    setPassword: (userId: string, passwordHash: string, at: Date) => {
      credentials.set(userId, {
        passwordHash,
        passwordSetAt: at,
        failedAttempts: 0,
        lockedUntil: null,
      });
      return Promise.resolve();
    },
    recordFailure: (userId: string, max: number, lockUntil: Date) => {
      const found = credentials.get(userId);
      if (!found) return Promise.resolve({ justLocked: false });
      const failed = found.failedAttempts + 1;
      const locks = failed >= max;
      credentials.set(userId, {
        ...found,
        failedAttempts: locks ? 0 : failed,
        lockedUntil: locks ? lockUntil : found.lockedUntil,
      });
      return Promise.resolve({ justLocked: locks });
    },
    clearFailures: (userId: string) => {
      const found = credentials.get(userId);
      if (found) credentials.set(userId, { ...found, failedAttempts: 0 });
      return Promise.resolve();
    },
    createLink: (input: {
      userId: string;
      tokenHash: string;
      purpose: 'set' | 'reset';
      expiresAt: Date;
    }) => {
      links.push({
        ...input,
        id: `link${String(links.length + 1)}`,
        usedAt: null,
        createdAt: new Date(),
      });
      return Promise.resolve();
    },
    findLink: (tokenHash: string) =>
      Promise.resolve(links.find((l) => l.tokenHash === tokenHash) ?? null),
    useLink: (id: string, at: Date) => {
      const link = links.find((l) => l.id === id);
      if (!link || link.usedAt || link.expiresAt <= at) return Promise.resolve(false);
      link.usedAt = at;
      return Promise.resolve(true);
    },
    retireLinks: (userId: string, at: Date) => {
      for (const link of links) if (link.userId === userId && !link.usedAt) link.usedAt = at;
      return Promise.resolve();
    },
    countRecentLinks: (userId: string, since: Date) =>
      Promise.resolve(links.filter((l) => l.userId === userId && l.createdAt >= since).length),
    trustDevice: () => Promise.resolve(),
    findTrustedDevice: (tokenHash: string, now: Date) =>
      Promise.resolve(devices.find((d) => d.tokenHash === tokenHash && d.expiresAt > now) ?? null),
    touchTrustedDevice: () => Promise.resolve(),
    forgetDevices: (userId: string) => {
      devices = devices.filter((d) => d.userId !== userId);
      return Promise.resolve();
    },
  },
}));

vi.mock('../src/integrations/messaging.js', () => ({
  getMailer: () => ({
    send: (email: { to: string; subject: string; text: string }) => {
      emails.push(email);
      return Promise.resolve();
    },
  }),
}));

const { passwordService } = await import('../src/domains/auth/password.service.js');
const { digest, TRUSTED_DEVICE_COOKIE } = await import('../src/auth/trusted-device.js');

const PASSWORD = 'correct horse battery';

function addUser(overrides: Partial<FakeUser> = {}): FakeUser {
  const user: FakeUser = {
    id: `usr${String(users.length + 1)}`,
    name: 'Renee Alvarez',
    email: 'renee@plastago.com.au',
    mobile: null,
    role: 'office-staff',
    roles: ['office-staff'],
    status: 'active',
    jobTitle: null,
    brandIds: [],
    accountId: null,
    lastSignedInAt: null,
    ...overrides,
  };
  users.push(user);
  return user;
}

async function withPassword(user: FakeUser, password = PASSWORD) {
  credentials.set(user.id, {
    passwordHash: await hashPassword(password),
    passwordSetAt: new Date(),
    failedAttempts: 0,
    lockedUntil: null,
  });
}

const ctx = (cookie = '') => ({
  ip: '203.0.113.10',
  headers: new Headers(cookie ? { cookie } : {}),
});

function reasonOf(error: unknown): AuthReason | undefined {
  const issues = (error as { issues?: Array<{ path: string; message: string }> }).issues ?? [];
  return issues.find((issue) => issue.path === AUTH_REASON_PATH)?.message as AuthReason | undefined;
}

async function expectIncorrect(call: Promise<unknown>) {
  const error = await call.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(reasonOf(error)).toBe('PASSWORD_INCORRECT');
}

/** The secret in the last emailed link — what the person would click. */
function lastLinkSecret(): string {
  const text = emails.at(-1)?.text ?? '';
  return /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? '';
}

beforeEach(() => {
  users = [];
  credentials = new Map();
  links = [];
  devices = [];
  emails = [];
  signIns = [];
  sessionsEndedFor = [];
  secondFactorFor = [];
  trustedSignInFor = [];
});

describe('signing in with a password', () => {
  it('emails the code after a right password — the second factor', async () => {
    const user = addUser();
    await withPassword(user);

    const { result } = await passwordService.signIn(
      { email: user.email!, password: PASSWORD },
      ctx(),
    );

    expect(result.status).toBe('code-sent');
    expect(secondFactorFor).toEqual([user.id]);
  });

  it('gives one answer for a wrong password, an unknown address, a customer and no password yet', async () => {
    const staff = addUser();
    await withPassword(staff);
    const customer = addUser({
      email: 'site@builder.com.au',
      role: 'customer-administrator',
      roles: ['customer-administrator'],
    });
    await withPassword(customer);
    const fresh = addUser({ email: 'new@plastago.com.au' });

    await expectIncorrect(
      passwordService.signIn({ email: staff.email!, password: 'not the password' }, ctx()),
    );
    await expectIncorrect(
      passwordService.signIn({ email: 'nobody@plastago.com.au', password: PASSWORD }, ctx()),
    );
    await expectIncorrect(
      passwordService.signIn({ email: customer.email!, password: PASSWORD }, ctx()),
    );
    await expectIncorrect(
      passwordService.signIn({ email: fresh.email!, password: PASSWORD }, ctx()),
    );
    expect(secondFactorFor).toEqual([]);
  });

  it('refuses a suspended account with the same answer', async () => {
    const user = addUser({ status: 'suspended' });
    await withPassword(user);
    await expectIncorrect(
      passwordService.signIn({ email: user.email!, password: PASSWORD }, ctx()),
    );
  });

  it('locks after five wrong in a row, tells the owner once, and holds against the right one', async () => {
    const user = addUser();
    await withPassword(user);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expectIncorrect(
        passwordService.signIn({ email: user.email!, password: 'wrong guess' }, ctx()),
      );
    }
    // Locked now: even the right password gets the same answer, and no code.
    await expectIncorrect(
      passwordService.signIn({ email: user.email!, password: PASSWORD }, ctx()),
    );

    expect(emails.filter((e) => e.subject.includes('locked'))).toHaveLength(1);
    expect(secondFactorFor).toEqual([]);
    expect(signIns).toContain('locked-out');
    expect(signIns.filter((o) => o === 'failed-password').length).toBeGreaterThanOrEqual(5);
  });

  it('skips the code on a PC this person trusted, and only theirs', async () => {
    const user = addUser();
    await withPassword(user);
    const other = addUser({ email: 'other@plastago.com.au' });
    const secret = 'A'.repeat(43);
    devices.push({
      id: 'd1',
      userId: other.id,
      tokenHash: digest(secret),
      expiresAt: new Date(Date.now() + 60_000),
    });

    // Somebody else's trusted cookie on a shared PC: still the code.
    const shared = await passwordService.signIn(
      { email: user.email!, password: PASSWORD },
      ctx(`${TRUSTED_DEVICE_COOKIE}=${secret}`),
    );
    expect(shared.result.status).toBe('code-sent');

    devices.push({
      id: 'd2',
      userId: user.id,
      tokenHash: digest('B'.repeat(43)),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const trusted = await passwordService.signIn(
      { email: user.email!, password: PASSWORD },
      ctx(`theme=dark; ${TRUSTED_DEVICE_COOKIE}=${'B'.repeat(43)}`),
    );
    expect(trusted.result.status).toBe('signed-in');
    expect(trustedSignInFor).toEqual([user.id]);
  });

  it('does not trust an expired PC', async () => {
    const user = addUser();
    await withPassword(user);
    devices.push({
      id: 'd1',
      userId: user.id,
      tokenHash: digest('C'.repeat(43)),
      expiresAt: new Date(Date.now() - 1000),
    });

    const { result } = await passwordService.signIn(
      { email: user.email!, password: PASSWORD },
      ctx(`${TRUSTED_DEVICE_COOKIE}=${'C'.repeat(43)}`),
    );
    expect(result.status).toBe('code-sent');
  });
});

describe('forgot password — and a first password', () => {
  it('emails an office account a link to SET a first password, or RESET one', async () => {
    const fresh = addUser();
    await passwordService.requestLink({ email: fresh.email! }, ctx());
    expect(emails.at(-1)?.subject).toContain('Set your');

    const known = addUser({ email: 'known@plastago.com.au' });
    await withPassword(known);
    await passwordService.requestLink({ email: known.email! }, ctx());
    expect(emails.at(-1)?.subject).toContain('Reset your');
    // The secret travels in the fragment, out of every server log.
    expect(emails.at(-1)?.text).toMatch(/\/auth\/set-password#[A-Za-z0-9_-]{43}/);
  });

  it('sends nothing to an unknown address or a customer — and says nothing either way', async () => {
    addUser({
      email: 'site@builder.com.au',
      role: 'customer-administrator',
      roles: ['customer-administrator'],
    });

    await expect(
      passwordService.requestLink({ email: 'nobody@plastago.com.au' }, ctx()),
    ).resolves.toBeUndefined();
    await expect(
      passwordService.requestLink({ email: 'site@builder.com.au' }, ctx()),
    ).resolves.toBeUndefined();
    expect(emails).toHaveLength(0);
  });

  it('sends at most three links an hour — the form is public', async () => {
    const user = addUser();
    for (let i = 0; i < 5; i += 1) await passwordService.requestLink({ email: user.email! }, ctx());
    expect(emails).toHaveLength(3);
  });
});

describe('setting the password from a link', () => {
  async function linkFor(user: FakeUser): Promise<string> {
    await passwordService.requestLink({ email: user.email! }, ctx());
    return lastLinkSecret();
  }

  it('greets them and says what the link is for', async () => {
    const user = addUser();
    const secret = await linkFor(user);
    await expect(passwordService.linkStatus(secret)).resolves.toMatchObject({
      purpose: 'set',
      name: 'Renee Alvarez',
    });
  });

  it('sets the password, ends every session, forgets every trusted PC and tells the owner', async () => {
    const user = addUser();
    devices.push({
      id: 'd1',
      userId: user.id,
      tokenHash: digest('D'.repeat(43)),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const secret = await linkFor(user);

    await passwordService.setPassword({ token: secret, password: PASSWORD }, ctx());

    expect(credentials.has(user.id)).toBe(true);
    expect(sessionsEndedFor).toEqual([user.id]);
    expect(devices).toHaveLength(0);
    expect(emails.at(-1)?.subject).toContain('password was changed');
    // And it signs in with it.
    const { result } = await passwordService.signIn(
      { email: user.email!, password: PASSWORD },
      ctx(),
    );
    expect(result.status).toBe('code-sent');
  });

  it('works once — a replay or a double click sets nothing', async () => {
    const user = addUser();
    const secret = await linkFor(user);
    await passwordService.setPassword({ token: secret, password: PASSWORD }, ctx());

    const replay = await passwordService
      .setPassword({ token: secret, password: 'another long password' }, ctx())
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(reasonOf(replay)).toBe('PASSWORD_LINK_INVALID');
  });

  it('honours only the newest link', async () => {
    const user = addUser();
    const first = await linkFor(user);
    await linkFor(user);

    const error = await passwordService.linkStatus(first).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(reasonOf(error)).toBe('PASSWORD_LINK_INVALID');
  });

  it('refuses an expired link', async () => {
    const user = addUser();
    const secret = await linkFor(user);
    links[0]!.expiresAt = new Date(Date.now() - 1000);

    const error = await passwordService.linkStatus(secret).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(reasonOf(error)).toBe('PASSWORD_LINK_INVALID');
  });

  it('refuses a password built from their own email', async () => {
    const user = addUser();
    const secret = await linkFor(user);

    await expect(
      passwordService.setPassword({ token: secret, password: 'renee-plastago-2026' }, ctx()),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'password' }] });
    // The link was not spent on the refusal.
    await expect(passwordService.linkStatus(secret)).resolves.toBeDefined();
  });
});

describe('the office sends a link — never a password', () => {
  it('emails a member of staff their link', async () => {
    const user = addUser();
    await expect(passwordService.sendLinkFor(user.id)).resolves.toEqual({
      sentTo: 'r••••@plastago.com.au',
    });
    expect(emails.at(-1)?.to).toBe(user.email);
  });

  it('explains why a driver, a suspended account or one with no email cannot have one', async () => {
    const driver = addUser({ email: 'driver@plastago.com.au', role: 'driver', roles: ['driver'] });
    const suspended = addUser({ email: 'gone@plastago.com.au', status: 'suspended' });
    const noEmail = addUser({ email: null, mobile: '0400111222' });

    await expect(passwordService.sendLinkFor(driver.id)).rejects.toMatchObject({ status: 409 });
    await expect(passwordService.sendLinkFor(suspended.id)).rejects.toMatchObject({ status: 409 });
    await expect(passwordService.sendLinkFor(noEmail.id)).rejects.toMatchObject({ status: 409 });
  });
});
