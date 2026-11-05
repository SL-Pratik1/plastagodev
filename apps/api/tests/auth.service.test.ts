import { OtpChallengeSchema, SessionSchema } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from './helpers/fake-brands.js';
import { AUTH_REASON_PATH, type AuthReason } from '../src/lib/auth-error.js';
import { createFakeAuth, createFakeRepository, VALID_CODE } from './helpers/fake-auth.js';

/**
 * The sign-in state machine (§9, M1.5).
 *
 * These assert on the REASON a sign-in failed, not just that it did. That
 * distinction is the product requirement: `auth-messages.ts` in the web app
 * shows different copy — and different recovery actions — for an expired code,
 * a wrong one and a spent challenge, so a service that collapsed them into
 * "authentication failed" would leave the user with no way forward.
 */

// GETTERS, not values: `vi.mock` factories are hoisted above every import, so
// the fakes do not exist yet when they run. Resolving them on each access lets
// `beforeEach` hand out a clean pair per test.
let repo: ReturnType<typeof createFakeRepository>;
let auth: ReturnType<typeof createFakeAuth>;

/*
 * §9 — every sign-in attempt is recorded, so the auth service reaches the users
 * repository. Faked: the real one would buffer against a MongoDB that is not
 * there and time the test out after five seconds.
 */
vi.mock('../src/domains/users/user.repository.js', () => ({
  userRepository: {
    recordSignIn: () => {
      signInsRecorded.push('recorded');
      return Promise.resolve();
    },
  },
}));

/** Sign-in rows the service wrote. Asserted where the trail is under test. */
const signInsRecorded: string[] = [];

vi.mock('../src/domains/auth/auth.repository.js', () => ({
  get authRepository() {
    return repo.repository;
  },
}));

vi.mock('../src/auth/better-auth.js', () => ({
  getAuth: () => auth,
  isAuthReady: () => true,
  initAuth: () => Promise.resolve(),
}));

/** "Trust this PC" writes to Mongo; here it only has to hand back its cookie. */
vi.mock('../src/auth/trusted-device.js', () => ({
  trustThisDevice: (userId: string) =>
    Promise.resolve(`plastago.trusted_device=for-${userId}; Path=/; HttpOnly`),
}));

const { authService } = await import('../src/domains/auth/auth.service.js');
const { overrideStaffPasswordRequiredForTests } = await import(
  '../src/auth/staff-login-policy.js'
);

const ctx = { ip: '203.0.113.10', headers: new Headers() };

/** The reason the API put at the reserved issue path. */
function reasonOf(error: unknown): AuthReason | undefined {
  const issues = (error as { issues?: Array<{ path: string; message: string }> }).issues ?? [];
  return issues.find((issue) => issue.path === AUTH_REASON_PATH)?.message as AuthReason | undefined;
}

async function expectReason(call: Promise<unknown>, reason: AuthReason): Promise<unknown> {
  const error = await call.then(
    () => {
      throw new Error(`expected ${reason} but the call resolved`);
    },
    (caught: unknown) => caught,
  );
  expect(reasonOf(error)).toBe(reason);
  return error;
}

beforeEach(() => {
  repo = createFakeRepository();
  auth = createFakeAuth();
  /*
   * The code state machine below is the one drivers and customers use, and it
   * is the same machine whoever is signing in — so it runs with the staff
   * password rule OFF. The rule itself is the last describe in this file.
   */
  overrideStaffPasswordRequiredForTests(false);
});

describe('requestCode', () => {
  it('routes an email identifier to the email channel and masks the destination', async () => {
    repo.addUser({ email: 'renee@plastago.com.au' });

    const challenge = await authService.requestCode(
      { identifier: 'Renee@Plastago.com.au' },
      ctx,
    );

    expect(() => OtpChallengeSchema.parse(challenge)).not.toThrow();
    expect(challenge.channel).toBe('email');
    // Masked, and identical in shape to what the mock produced, so the screen
    // renders the same either side of the cutover.
    expect(challenge.sentTo).toBe('r••••@plastago.com.au');
    expect(challenge.attemptsRemaining).toBe(5);
    // Case-insensitive: the address is lowercased before it is resolved or sent.
    expect(auth.emailsSent).toEqual([{ email: 'renee@plastago.com.au', type: 'sign-in' }]);
  });

  it('routes an Australian mobile to SMS, in any format the keypad produces', async () => {
    repo.addUser({ email: null, mobile: '0412345678', role: 'driver' });

    const challenge = await authService.requestCode({ identifier: '+61 412 345 678' }, ctx);

    expect(challenge.channel).toBe('sms');
    expect(challenge.sentTo).toBe('•••• ••• 678');
    // Normalised to the stored form before lookup, or the driver is not found.
    expect(auth.smsSent).toEqual(['0412345678']);
  });

  it('reports an unknown identifier in development, so the screen is walkable', async () => {
    await expectReason(
      authService.requestCode({ identifier: 'nobody@plastago.com.au' }, ctx),
      'IDENTIFIER_UNKNOWN',
    );
    expect(auth.emailsSent).toHaveLength(0);
  });

  it('refuses a suspended account and sends nothing', async () => {
    repo.addUser({ email: 'gone@plastago.com.au', status: 'suspended' });

    await expectReason(
      authService.requestCode({ identifier: 'gone@plastago.com.au' }, ctx),
      'ACCOUNT_SUSPENDED',
    );
    expect(auth.emailsSent).toHaveLength(0);
  });

  it('lets an invited user sign in — that is how they activate', async () => {
    repo.addUser({ email: 'new@iplasta.com.au', status: 'invited' });

    const challenge = await authService.requestCode({ identifier: 'new@iplasta.com.au' }, ctx);

    expect(challenge.channel).toBe('email');
    expect(auth.emailsSent).toHaveLength(1);
  });

  it('caps codes per identifier, however many addresses ask for them', async () => {
    repo.addUser({ email: 'busy@plastago.com.au' });

    for (let i = 0; i < 6; i += 1) {
      await authService.requestCode({ identifier: 'busy@plastago.com.au' }, ctx);
    }

    // The seventh is refused: an SMS costs money and a flood of them is
    // harassment of whoever owns the number.
    await expect(
      authService.requestCode({ identifier: 'busy@plastago.com.au' }, {
        ...ctx,
        ip: '198.51.100.7',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
});

describe('verifyCode', () => {
  async function challengeFor(email = 'matt@plastago.com.au') {
    const user = repo.addUser({ email });
    const challenge = await authService.requestCode({ identifier: email }, ctx);
    return { user, challenge };
  }

  it('opens a session, forwards the cookie and stamps the sign-in', async () => {
    const { user, challenge } = await challengeFor();

    const result = await authService.verifyCode(
      { challengeId: challenge.challengeId, code: VALID_CODE },
      ctx,
    );

    expect(() => SessionSchema.parse(result.session)).not.toThrow();
    expect(result.session.user.id).toBe(user.id);
    expect(result.session.user.role).toBe('office-staff');
    expect(result.session.user.brandIds).toEqual([BRAND.plastago]);
    // The cookie has to reach our response or the browser stays signed out.
    expect(result.setCookie[0]).toContain('HttpOnly');
    expect(repo.signedIn).toHaveLength(1);
    expect(result.session.user.lastSignedInAt).not.toBeNull();
  });

  it('rejects a wrong code and says how many attempts are left', async () => {
    const { challenge } = await challengeFor();

    const error = await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: '000000' }, ctx),
      'CODE_INCORRECT',
    );

    // `auth-messages.ts` reads this exact key to warn before the last attempt.
    const issues = (error as { issues: Array<{ path: string; message: string }> }).issues;
    expect(issues).toEqual(
      expect.arrayContaining([{ path: 'attemptsRemaining', message: '4' }]),
    );
  });

  it('escalates to a burned challenge once the attempts run out', async () => {
    const { challenge } = await challengeFor();

    for (let i = 0; i < 4; i += 1) {
      await expectReason(
        authService.verifyCode({ challengeId: challenge.challengeId, code: '000000' }, ctx),
        'CODE_INCORRECT',
      );
    }

    // The fifth wrong guess is the last one: the screen must now say "start
    // again", not "try again".
    await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: '000000' }, ctx),
      'CODE_ATTEMPTS_EXCEEDED',
    );
  });

  it('treats an expired code as expired, and does not spend an attempt on it', async () => {
    const { challenge } = await challengeFor();
    repo.mutateChallenge(challenge.challengeId, { expiresAt: new Date(Date.now() - 1_000) });

    await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx),
      'CODE_EXPIRED',
    );

    // Running out of time is not a wrong guess. Charging an attempt for it
    // would punish the user for the delay.
    expect(repo.challenges.get(challenge.challengeId)?.attemptsRemaining).toBe(5);
  });

  it('reports an unknown challenge id rather than leaking that it never existed', async () => {
    await expectReason(
      authService.verifyCode({ challengeId: '0'.repeat(24), code: VALID_CODE }, ctx),
      'CHALLENGE_NOT_FOUND',
    );
  });

  it('cannot open two sessions from one code', async () => {
    const { challenge } = await challengeFor();

    await authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx);

    // A replayed request, or two arriving together. Only the first may win.
    await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx),
      'CHALLENGE_NOT_FOUND',
    );
    expect(repo.signedIn).toHaveLength(1);
  });

  it('refuses an account suspended between the code being sent and used', async () => {
    const email = 'about-to-go@plastago.com.au';
    const user = repo.addUser({ email });
    const challenge = await authService.requestCode({ identifier: email }, ctx);

    // The office suspends them while the code is in flight. Status is checked
    // again at verification for exactly this window — an offboarded user must
    // not get in on a code issued a minute earlier.
    repo.setUserStatus(user.id, 'suspended');

    await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx),
      'ACCOUNT_SUSPENDED',
    );
    expect(repo.signedIn).toHaveLength(0);
  });

  it('refuses a code whose account was deleted before it was used', async () => {
    const email = 'deleted@plastago.com.au';
    const user = repo.addUser({ email });
    const challenge = await authService.requestCode({ identifier: email }, ctx);

    repo.removeUser(user.id);

    await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx),
      'IDENTIFIER_UNKNOWN',
    );
  });
});

describe('resendCode', () => {
  it('refuses until the cooldown has elapsed', async () => {
    repo.addUser({ email: 'matt@plastago.com.au' });
    const challenge = await authService.requestCode(
      { identifier: 'matt@plastago.com.au' },
      ctx,
    );

    await expectReason(
      authService.resendCode(challenge.challengeId, ctx),
      'RESEND_TOO_SOON',
    );
  });

  it('issues a fresh window and refills the attempts once it has', async () => {
    repo.addUser({ email: 'matt@plastago.com.au' });
    const challenge = await authService.requestCode(
      { identifier: 'matt@plastago.com.au' },
      ctx,
    );

    // Spend an attempt, then let the cooldown pass.
    await expectReason(
      authService.verifyCode({ challengeId: challenge.challengeId, code: '000000' }, ctx),
      'CODE_INCORRECT',
    );
    repo.mutateChallenge(challenge.challengeId, {
      resendAvailableAt: new Date(Date.now() - 1_000),
    });

    const refreshed = await authService.resendCode(challenge.challengeId, ctx);

    expect(refreshed.attemptsRemaining).toBe(5);
    expect(new Date(refreshed.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(auth.emailsSent).toHaveLength(2);
  });

  it('will not resend against a challenge that has already been used', async () => {
    repo.addUser({ email: 'matt@plastago.com.au' });
    const challenge = await authService.requestCode(
      { identifier: 'matt@plastago.com.au' },
      ctx,
    );
    await authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx);

    await expectReason(
      authService.resendCode(challenge.challengeId, ctx),
      'CHALLENGE_NOT_FOUND',
    );
  });
});

describe('signOut', () => {
  it('succeeds even with no live session, and returns the clearing cookie', async () => {
    const cookies = await authService.signOut(ctx);
    expect(cookies).toHaveLength(1);
  });
});

describe('the role invariant', () => {
  it('refuses a user whose active role is not one they hold', async () => {
    // A privilege bug, not a display bug: permission checks read the ACTIVE
    // role, so signing this session would grant `super-admin` to someone who
    // only holds `driver`. Mongo cannot express "role must be in roles", so
    // this is the only place it can be caught.
    const user = repo.addUser({ email: 'broken@plastago.com.au', role: 'driver' });
    repo.setUserRoles(user.id, 'super-admin', ['driver']);

    const challenge = await authService.requestCode(
      { identifier: 'broken@plastago.com.au' },
      ctx,
    );

    await expect(
      authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

/**
 * Working as another of your own roles (Matt, 27:01).
 *
 * ── Why these assert on PERSISTENCE, not on a return value ────────────────
 * Because persistence is the entire feature. The switch already worked as
 * browser state and was still unusable: the driver surface has its own origin
 * (§6A.5), so reaching it is a page load, and a page load discards whatever the
 * console was holding. The far side then read the stored role, found the
 * allocator he had just stopped being, and sent him back — a control that
 * looked like it did something and could never once have worked. A plain
 * refresh reproduced it on a single origin.
 *
 * So what is under test is that the answer survives the request that set it.
 */
describe('setActiveRole', () => {
  const PHONE = 'a0000000000000000000000a';
  const OFFICE_PC = 'b0000000000000000000000b';

  /** One of his devices signed in — each is its own session. */
  function onDevice(userId: string, sessionId: string) {
    auth.setSession({
      user: { id: userId },
      session: {
        id: sessionId,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
  }

  /** The allocator who covers a driver's shift — the only dual-role pairing. */
  function signedInDriverManager() {
    const user = repo.addUser({ email: 'allocations@plastago.com.au', role: 'allocator' });
    repo.setUserRoles(user.id, 'allocator', ['allocator', 'driver']);
    onDevice(user.id, PHONE);
    return user;
  }

  it('reports the chosen role and keeps reporting it on the next session read', async () => {
    signedInDriverManager();

    const switched = await authService.setActiveRole('driver', ctx);
    expect(switched.user.role).toBe('driver');

    // The one that matters: a fresh read, standing in for the reload or the
    // hop to the driver origin that used to undo the switch.
    const reloaded = await authService.getSession(ctx);
    expect(reloaded?.user.role).toBe('driver');
  });

  it('leaves the role they ARE alone, so they stay an allocator on the users grid', async () => {
    const user = signedInDriverManager();

    await authService.setActiveRole('driver', ctx);

    // `role` names the person; the session's choice names what they are doing.
    // Writing the cover into `role` would drop him out of the office's
    // allocator list every time he drove for an afternoon.
    const stored = await repo.repository.findUserById(user.id);
    expect(stored?.role).toBe('allocator');
    expect(repo.sessionRoleOf(PHONE)).toBe('driver');
  });

  it('clears the override when they switch back, rather than storing it again', async () => {
    signedInDriverManager();

    await authService.setActiveRole('driver', ctx);
    const back = await authService.setActiveRole('allocator', ctx);

    expect(back.user.role).toBe('allocator');
    // Otherwise "is this person covering right now?" stops being answerable.
    expect(repo.sessionRoleOf(PHONE)).toBeNull();
  });

  /*
   * ⚠️ The bug this replaced: the choice was stored on the USER, so switching
   * to driver on his phone sent the console on his office PC to the driver app
   * on its next load — and "Back to the console" there undid it on the phone.
   */
  it('keeps each device to its own choice', async () => {
    const user = signedInDriverManager();
    await authService.setActiveRole('driver', ctx);

    onDevice(user.id, OFFICE_PC);
    expect((await authService.getSession(ctx))?.user.role).toBe('allocator');

    onDevice(user.id, PHONE);
    expect((await authService.getSession(ctx))?.user.role).toBe('driver');
  });

  /*
   * A session that lapses without a sign-out used to leave the choice behind,
   * so Friday's cover put Monday's fresh sign-in on an empty run sheet.
   */
  it('starts a fresh sign-in on their usual role, whatever an old session chose', async () => {
    const user = signedInDriverManager();
    await authService.setActiveRole('driver', ctx);

    // Monday: the phone's session has expired and he signs in again.
    auth.setSession(null);
    const challenge = await authService.requestCode(
      { identifier: 'allocations@plastago.com.au' },
      ctx,
    );
    const signedIn = await authService.verifyCode(
      { challengeId: challenge.challengeId, code: VALID_CODE },
      ctx,
    );

    expect(signedIn.session.user.id).toBe(user.id);
    expect(signedIn.session.user.role).toBe('allocator');
  });

  it('refuses a role the user does not hold', async () => {
    signedInDriverManager();

    // The check that keeps this a switcher rather than a way to award yourself
    // a role. The body arrives from a browser.
    await expect(authService.setActiveRole('super-admin', ctx)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('refuses when nobody is signed in', async () => {
    await expect(authService.setActiveRole('driver', ctx)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
  });

  it('falls back to their usual role when the cover role is taken away', async () => {
    const user = signedInDriverManager();
    await authService.setActiveRole('driver', ctx);

    // The office unticks "also drives" while he is still signed in.
    repo.setUserRoles(user.id, 'allocator', ['allocator']);

    // Not a lockout: he keeps the console he has every right to, and the stale
    // override is simply ignored.
    const session = await authService.getSession(ctx);
    expect(session?.user.role).toBe('allocator');
  });

  it('ends the cover at sign-out', async () => {
    const user = signedInDriverManager();
    await authService.setActiveRole('driver', ctx);

    await authService.signOut(ctx);

    // A switch should outlive a reload — that is the point — but not a
    // deliberate exit. The choice went with the session sign-out destroyed;
    // the next session starts on his usual role.
    onDevice(user.id, OFFICE_PC);
    expect((await authService.getSession(ctx))?.user.role).toBe('allocator');
  });
});

/*
 * ⚠️ Office staff sign in with a password AND an emailed code (Matt, 2 Nov).
 * The single choke point is the roles a session carries: only one opened with
 * a password holds an office role. These run with the rule ON, as production
 * always does.
 */
describe('office staff need a password (2 Nov)', () => {
  const SESSION = 'c0000000000000000000000c';

  beforeEach(() => {
    overrideStaffPasswordRequiredForTests(true);
  });

  function onSession(userId: string) {
    auth.setSession({
      user: { id: userId },
      session: { id: SESSION, createdAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) },
    });
  }

  it('sends an office-only account no code — a code alone would open nothing', async () => {
    repo.addUser({ email: 'renee@plastago.com.au', role: 'office-staff' });

    // Development names the reason; production answers with a decoy instead.
    await expectReason(
      authService.requestCode({ identifier: 'renee@plastago.com.au' }, ctx),
      'PASSWORD_REQUIRED',
    );
    expect(auth.emailsSent).toHaveLength(0);
  });

  it('lets a customer or a driver sign in with a code exactly as before', async () => {
    repo.addUser({ email: null, mobile: '0412345678', role: 'driver' });

    const challenge = await authService.requestCode({ identifier: '0412345678' }, ctx);
    const { session } = await authService.verifyCode(
      { challengeId: challenge.challengeId, code: VALID_CODE },
      ctx,
    );

    expect(session.user.roles).toEqual(['driver']);
  });

  it('gives an allocator who drives the DRIVER role only, from an SMS code', async () => {
    const user = repo.addUser({ email: null, mobile: '0412345678', role: 'allocator' });
    repo.setUserRoles(user.id, 'allocator', ['allocator', 'driver']);

    const challenge = await authService.requestCode({ identifier: '0412345678' }, ctx);
    const { session } = await authService.verifyCode(
      { challengeId: challenge.challengeId, code: VALID_CODE },
      ctx,
    );

    // The console needs his password; on the driver app he is a driver.
    expect(session.user.roles).toEqual(['driver']);
    expect(session.user.role).toBe('driver');
  });

  it('opens the console from a code that follows the password, and marks the session', async () => {
    const user = repo.addUser({ email: 'renee@plastago.com.au', role: 'office-staff' });

    const challenge = await authService.issueSecondFactor(user, ctx);
    expect(challenge.purpose).toBe('second-factor');
    expect(auth.emailsSent).toEqual([{ email: 'renee@plastago.com.au', type: 'sign-in' }]);

    const { session, setCookie } = await authService.verifyCode(
      { challengeId: challenge.challengeId, code: VALID_CODE },
      ctx,
    );

    expect(session.user.roles).toEqual(['office-staff']);
    expect(repo.verifiedTokens).toHaveLength(1);
    // Not ticked — no trusted PC.
    expect(setCookie.some((cookie) => cookie.startsWith('plastago.trusted_device='))).toBe(false);
  });

  it('trusts the PC when ticked — after a password, never from a code alone', async () => {
    const office = repo.addUser({ email: 'renee@plastago.com.au', role: 'office-staff' });
    const second = await authService.issueSecondFactor(office, ctx);
    const trusted = await authService.verifyCode(
      { challengeId: second.challengeId, code: VALID_CODE, trustDevice: true },
      ctx,
    );
    expect(trusted.setCookie.some((c) => c.startsWith('plastago.trusted_device='))).toBe(true);

    repo.addUser({ email: null, mobile: '0412345678', role: 'driver' });
    const codeOnly = await authService.requestCode({ identifier: '0412345678' }, ctx);
    const driver = await authService.verifyCode(
      { challengeId: codeOnly.challengeId, code: VALID_CODE, trustDevice: true },
      ctx,
    );
    expect(driver.setCookie.some((c) => c.startsWith('plastago.trusted_device='))).toBe(false);
  });

  it('drops office roles from every request on a session opened without a password', async () => {
    const user = repo.addUser({ email: 'allocations@plastago.com.au', role: 'allocator' });
    repo.setUserRoles(user.id, 'allocator', ['allocator', 'driver']);
    onSession(user.id);

    expect((await authService.getSession(ctx))?.user.roles).toEqual(['driver']);

    repo.verifySession(SESSION);
    expect((await authService.getSession(ctx))?.user.roles).toEqual(['allocator', 'driver']);
  });

  it('still refuses an inconsistent record, rather than quietly repairing it', async () => {
    // Main role super-admin, held roles driver: the password rule must not
    // "fall back" to driver and hide the bug — it is refused as it always was.
    const user = repo.addUser({ email: null, mobile: '0412345678', role: 'driver' });
    repo.setUserRoles(user.id, 'super-admin', ['driver']);

    const challenge = await authService.requestCode({ identifier: '0412345678' }, ctx);
    await expect(
      authService.verifyCode({ challengeId: challenge.challengeId, code: VALID_CODE }, ctx),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('signs an office-only account out of a session opened without a password', async () => {
    const user = repo.addUser({ email: 'renee@plastago.com.au', role: 'office-staff' });
    onSession(user.id);

    expect(await authService.getSession(ctx)).toBeNull();
  });

  it('will not switch a code-only session to an office role', async () => {
    const user = repo.addUser({ email: 'allocations@plastago.com.au', role: 'allocator' });
    repo.setUserRoles(user.id, 'allocator', ['allocator', 'driver']);
    onSession(user.id);

    await expect(authService.setActiveRole('allocator', ctx)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('opens a password-verified session on a trusted PC without sending a code', async () => {
    const user = repo.addUser({ email: 'renee@plastago.com.au', role: 'office-staff' });

    const { session } = await authService.signInTrusted(user, ctx);

    expect(session.user.roles).toEqual(['office-staff']);
    expect(auth.codesCreated).toEqual(['renee@plastago.com.au']);
    expect(auth.emailsSent).toHaveLength(0);
    expect(repo.verifiedTokens).toHaveLength(1);
  });
});
