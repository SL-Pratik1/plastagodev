import { isOfficeRole, type Role } from '@plastago/shared';
import { env, isProduction } from '../config/env.js';

/**
 * Office staff sign-in (Matt, 2 Nov): *"ERP Logins need to be changed to
 * username and password with an email code 2FA that has an option to trust
 * this PC that gives a 7-day window before needing a 2FA code again."*
 *
 * ── The one rule everything else follows from ──────────────────────────────
 * A session proves a PASSWORD or it does not, and only one that does carries
 * an office role. Every permission check on the server reads the roles
 * `authService` builds into the session, so filtering them there is a single
 * choke point — there is no second door to forget to lock:
 *
 *  • the console sign-in: password, then the emailed code (or a trusted PC);
 *  • a CODE-only sign-in — the driver app's SMS, the portal's email code —
 *    keeps every role except the office ones. An allocator covering a run
 *    signs into the driver app as he always has and is a driver there; the
 *    console needs his password (the user's choice, 3 Nov).
 *
 * A separate module so a test can switch the rule without re-parsing `env`.
 */

let testOverride: boolean | null = null;

/** Whether office roles need a password. Always in production, whatever the variable or a test says. */
export function staffPasswordRequired(): boolean {
  if (isProduction) return true;
  return testOverride ?? env.AUTH_STAFF_PASSWORD_REQUIRED;
}

/**
 * Test seam — forces the rule on or off for a suite; `null` returns it to the
 * environment. Ignored in production, like everything above.
 */
export function overrideStaffPasswordRequiredForTests(value: boolean | null): void {
  testOverride = value;
}

/**
 * The roles a session may carry: all of them once a password is proven, and
 * none of the office ones before. Order is kept, so the first left is the
 * natural fallback for an office "main" role.
 */
export function rolesForSession(roles: readonly Role[], passwordVerified: boolean): Role[] {
  if (passwordVerified || !staffPasswordRequired()) return [...roles];
  return roles.filter((role) => !isOfficeRole(role));
}

/** True when this person can get NOTHING without a password — an office-only account. */
export function needsPasswordForAnyAccess(roles: readonly Role[]): boolean {
  return rolesForSession(roles, false).length === 0;
}
