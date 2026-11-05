import {
  isOfficeRole,
  type ForgotPassword,
  type PasswordLinkStatus,
  type PasswordSignIn,
  type PasswordSignInResult,
  type SetPassword,
} from '@plastago/shared';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import { digest, isTrustedDevice, newSecret } from '../../auth/trusted-device.js';
import { AppError } from '../../lib/app-error.js';
import { authError } from '../../lib/auth-error.js';
import { logger } from '../../lib/logger.js';
import { maskIdentifier } from '../../lib/mask-identifier.js';
import { getMailer } from '../../integrations/messaging.js';
import {
  buildAccountLockedEmail,
  buildPasswordChangedEmail,
  buildPasswordLinkEmail,
  forgotPasswordUrl,
  passwordLinkUrl,
} from '../../integrations/password-messages.js';
import { authRepository, type UserRecord } from './auth.repository.js';
import { authService, noteSignIn, type RequestContext } from './auth.service.js';
import { passwordRepository } from './password.repository.js';

const log = logger.child({ module: 'password-service' });

/** Five wrong passwords in a row lock the account for fifteen minutes. */
const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
/** "Forgot password?" links are short-lived: the person asking is at the screen now. */
const FORGOT_LINK_MINUTES = 30;
/** Invitations, and links the office sends, may wait in an inbox over a weekend. */
const INVITE_LINK_HOURS = 72;
/** Links one person can be sent an hour — the forgot form is public. */
const LINKS_PER_HOUR = 3;

/**
 * Office staff passwords (Matt, 2 Nov) — the first factor of the console
 * sign-in, and how a password is set and reset. Staff create their own (the
 * user's choice, 3 Nov): nobody, the super admin included, ever knows one.
 *
 * ── What is deliberately indistinguishable ─────────────────────────────────
 * "Email or password is incorrect" for an unknown address, a customer's, a
 * suspended account, a locked one and a wrong password alike; and "check your
 * inbox" from "Forgot password?" whatever was typed. The console's sign-in is
 * on the public internet, and which addresses are staff is the first thing
 * worth knowing before a phishing run. The OWNER is told by email instead.
 */
export const passwordService = {
  /** POST /auth/password/sign-in — then the emailed code, or straight in on a trusted PC. */
  async signIn(
    { email, password }: PasswordSignIn,
    ctx: RequestContext,
  ): Promise<{ result: PasswordSignInResult; setCookie: string[] }> {
    const user = officeUser(await authRepository.findUserByEmail(email));
    const credential = user ? await passwordRepository.findCredential(user.id) : null;
    const now = new Date();
    const attempt = user ? { userId: user.id, identifier: email, channel: 'email' as const } : null;

    if (credential?.lockedUntil && credential.lockedUntil > now) {
      if (attempt) await noteSignIn(attempt, 'locked-out', ctx);
      throw incorrect();
    }

    /*
     * ⚠️ ALWAYS hashed, even with nothing to compare against. scrypt takes
     * tens of milliseconds by design; skipping it for an unknown address would
     * answer that address measurably faster than a wrong password.
     */
    const matches = await verifyPassword({
      hash: credential?.passwordHash ?? (await dummyHash()),
      password,
    });

    if (!user || !credential || !matches) {
      if (user && credential) {
        const lockUntil = new Date(now.getTime() + LOCK_MINUTES * 60 * 1000);
        const { justLocked } = await passwordRepository.recordFailure(
          user.id,
          MAX_ATTEMPTS,
          lockUntil,
        );
        if (justLocked) await notifyLocked(user);
      }
      if (attempt) await noteSignIn(attempt, 'failed-password', ctx);
      throw incorrect();
    }

    await passwordRepository.clearFailures(user.id);

    // Right password. A PC trusted in the last seven days skips the code (Matt, 2 Nov).
    if (await isTrustedDevice(user.id, ctx.headers)) {
      const signedIn = await authService.signInTrusted(user, ctx);
      return {
        result: { status: 'signed-in', session: signedIn.session },
        setCookie: signedIn.setCookie,
      };
    }

    const challenge = await authService.issueSecondFactor(user, ctx);
    return { result: { status: 'code-sent', challenge }, setCookie: [] };
  },

  /**
   * POST /auth/password/forgot — and how an existing member of staff sets
   * their FIRST password. Answers the same whatever was typed; only an office
   * account is actually sent a link.
   */
  async requestLink({ email }: ForgotPassword, ctx: RequestContext): Promise<void> {
    const user = officeUser(await authRepository.findUserByEmail(email));
    if (!user) {
      log.info('password link asked for an address with no office account — nothing sent');
      return;
    }
    await sendLink(user, FORGOT_LINK_MINUTES, ctx.ip);
  },

  /** GET /auth/password/link/:token — whether a link still works, before the form is shown. */
  async linkStatus(token: string): Promise<PasswordLinkStatus> {
    const { link, user } = await liveLink(token);
    return { purpose: link.purpose, name: user.name, expiresAt: link.expiresAt.toISOString() };
  },

  /**
   * POST /auth/password/set — the password from a link.
   *
   * Then: the link and any other is spent, every trusted PC forgotten and every
   * session ended, so whatever the old password opened is closed — and the
   * owner is told, in case it was not them.
   */
  async setPassword({ token, password }: SetPassword, ctx: RequestContext): Promise<void> {
    const { link, user } = await liveLink(token);
    assertNotTheirEmail(password, user);

    const hash = await hashPassword(password);
    const now = new Date();

    // Spent FIRST, atomically: a double click or a replay sets one password, not two.
    if (!(await passwordRepository.useLink(link.id, now))) throw invalidLink();

    await passwordRepository.setPassword(user.id, hash, now);
    await passwordRepository.retireLinks(user.id, now);
    await passwordRepository.forgetDevices(user.id);
    const ended = await authRepository.deleteSessionsForUser(user.id);

    log.info(
      { userId: user.id, purpose: link.purpose, sessionsEnded: ended, ip: ctx.ip },
      'password set',
    );

    if (user.email) {
      try {
        await getMailer().send(buildPasswordChangedEmail(user.email, { name: user.name }));
      } catch (error) {
        // The password IS changed; a lost confirmation must not say otherwise.
        log.error({ err: error, userId: user.id }, 'could not send the password-changed email');
      }
    }
  },

  /**
   * POST /users/:id/password-link — the office sends a member of staff a link:
   * a first password, or a forgotten one. The office never sees or sets the
   * password itself.
   */
  async sendLinkFor(userId: string): Promise<{ sentTo: string }> {
    const user = await authRepository.findUserById(userId);
    if (!user) throw AppError.notFound('No such user');
    if (!user.roles.some(isOfficeRole)) {
      throw AppError.conflict(`${user.name} signs in with a code — there is no password to set`);
    }
    if (user.status === 'suspended') {
      throw AppError.conflict(`${user.name} is suspended — restore them before sending a link`);
    }
    if (!user.email) {
      throw AppError.conflict(`${user.name} has no email address to send a link to`);
    }

    const sentTo = await sendLink(user, INVITE_LINK_HOURS * 60, null, { force: true });
    return { sentTo };
  },

  /**
   * A set-password link for an invitation, returned rather than emailed — the
   * invitation email carries it (`user.service`). 72 hours, like any link the
   * office sends.
   */
  async invitationLink(userId: string): Promise<{ url: string; hours: number }> {
    const secret = newSecret();
    const now = new Date();
    await passwordRepository.retireLinks(userId, now);
    await passwordRepository.createLink({
      userId,
      tokenHash: digest(secret),
      purpose: 'set',
      expiresAt: new Date(now.getTime() + INVITE_LINK_HOURS * 60 * 60 * 1000),
      requestIp: null,
    });
    return { url: passwordLinkUrl(secret), hours: INVITE_LINK_HOURS };
  },
};

/* ── Internals ───────────────────────────────────────────────────────────── */

/** The person, if they are an active office account — the only kind with a password. */
function officeUser(user: UserRecord | null): UserRecord | null {
  return user && user.status !== 'suspended' && user.roles.some(isOfficeRole) && user.email
    ? user
    : null;
}

/**
 * Emails a fresh link and retires every older one, so only the newest works.
 * `set` for somebody with no password yet, `reset` otherwise. At most three an
 * hour unless the office is sending it (`force`).
 */
async function sendLink(
  user: UserRecord,
  minutes: number,
  ip: string | null,
  options: { force?: boolean } = {},
): Promise<string> {
  const email = user.email ?? '';
  const now = new Date();

  if (!options.force) {
    const since = new Date(now.getTime() - 60 * 60 * 1000);
    if ((await passwordRepository.countRecentLinks(user.id, since)) >= LINKS_PER_HOUR) {
      log.warn({ userId: user.id }, 'password link limit reached — nothing sent');
      return maskIdentifier(email, 'email');
    }
  }

  const purpose = (await passwordRepository.findCredential(user.id)) ? 'reset' : 'set';
  const secret = newSecret();
  await passwordRepository.retireLinks(user.id, now);
  await passwordRepository.createLink({
    userId: user.id,
    tokenHash: digest(secret),
    purpose,
    expiresAt: new Date(now.getTime() + minutes * 60 * 1000),
    requestIp: ip,
  });

  await getMailer().send(
    buildPasswordLinkEmail(email, {
      name: user.name,
      url: passwordLinkUrl(secret),
      purpose,
      minutes,
    }),
  );
  log.info({ userId: user.id, purpose, minutes }, 'password link sent');
  return maskIdentifier(email, 'email');
}

/** A link that still works, and the office account it belongs to — or a 404 the page explains. */
async function liveLink(token: string) {
  const link = await passwordRepository.findLink(digest(token));
  if (!link || link.usedAt || link.expiresAt <= new Date()) throw invalidLink();

  const user = officeUser(await authRepository.findUserById(link.userId));
  if (!user) throw invalidLink();
  return { link, user };
}

/**
 * The password must not be the person's email, or contain the part before the
 * "@" — the first thing anybody who knows the address would try.
 */
function assertNotTheirEmail(password: string, user: UserRecord): void {
  const email = (user.email ?? '').toLowerCase();
  const local = email.split('@')[0] ?? '';
  const lowered = password.toLowerCase();
  if (lowered === email || (local.length >= 4 && lowered.includes(local))) {
    throw AppError.validation('Choose a password that is not based on your email', [
      { path: 'password', message: 'Don’t use your email address in your password' },
    ]);
  }
}

/** The owner hears about the lock — the screen never says it, see the note at the top. */
async function notifyLocked(user: UserRecord): Promise<void> {
  log.warn({ userId: user.id }, 'account locked after repeated wrong passwords');
  if (!user.email) return;
  try {
    await getMailer().send(
      buildAccountLockedEmail(user.email, {
        name: user.name,
        minutes: LOCK_MINUTES,
        resetUrl: forgotPasswordUrl(),
      }),
    );
  } catch (error) {
    log.error({ err: error, userId: user.id }, 'could not send the locked-account email');
  }
}

function incorrect(): AppError {
  return authError('PASSWORD_INCORRECT', 'Email or password is incorrect');
}

function invalidLink(): AppError {
  return authError('PASSWORD_LINK_INVALID', 'This link has expired or has already been used');
}

/** A real scrypt hash of nothing anyone knows, made once, so a refusal costs what a check does. */
let dummy: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummy ??= hashPassword(newSecret());
  return dummy;
}
