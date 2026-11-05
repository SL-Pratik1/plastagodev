import * as z from 'zod';
import { ROLES, type Role } from '../constants.js';
import { IsoDateTimeSchema, ObjectIdSchema } from './primitives.js';

/**
 * Identity, session and OTP contract (§9, M1.5).
 *
 * Declared here rather than in the web app because SSO spans every surface —
 * admin console, customer portal, driver PWA and the Flutter app all resolve the
 * same session shape (§9). One definition, four consumers.
 *
 * ⚠️ No endpoints are declared for these schemas yet. They are the *shapes* the
 * UI is built against; the paths join `openapi/document.ts` when the auth domain
 * is implemented, so the contract stays generated rather than hand-written.
 */

export const RoleSchema = z.enum(ROLES).meta({ id: 'Role' });

/**
 * Which application a role signs in to. `driver` is a SEPARATE Vite app with its
 * own service worker (§6A.5), so it is a surface, not a route group.
 */
export const SURFACES = ['admin', 'portal', 'driver'] as const;
export const SurfaceSchema = z.enum(SURFACES).meta({ id: 'Surface' });
export type Surface = z.infer<typeof SurfaceSchema>;

/** A1 email OTP · A2 SMS OTP. There are no passwords in this product (§9). */
export const AUTH_CHANNELS = ['email', 'sms'] as const;
export const AuthChannelSchema = z.enum(AUTH_CHANNELS).meta({ id: 'AuthChannel' });
export type AuthChannel = z.infer<typeof AuthChannelSchema>;

/** Human labels for the seven roles, so no surface invents its own wording. */
export const ROLE_LABELS: Record<Role, string> = {
  'super-admin': 'Super admin',
  operations: 'Operations',
  'office-staff': 'Office staff',
  allocator: 'Allocator',
  driver: 'Driver',
  'customer-administrator': 'Customer administrator',
  'customer-site-supervisor': 'Site supervisor',
};

/** Where each role belongs after sign-in (§6A.5 role-based routing). */
export const ROLE_SURFACE: Record<Role, Surface> = {
  'super-admin': 'admin',
  operations: 'admin',
  'office-staff': 'admin',
  allocator: 'admin',
  driver: 'driver',
  'customer-administrator': 'portal',
  'customer-site-supervisor': 'portal',
};

/**
 * The console's roles — the ones that sign in with a PASSWORD and an emailed
 * code (Matt, 2 Nov: *"ERP Logins need to be changed to username and
 * password with an email code 2FA"*). Drivers and customers keep the code.
 *
 * Derived from `ROLE_SURFACE`, not listed again: a role that belongs to the
 * console is, by definition, one these rules protect, and two lists would
 * drift the day a role is added.
 */
export const OFFICE_ROLES: readonly Role[] = ROLES.filter((role) => ROLE_SURFACE[role] === 'admin');

export function isOfficeRole(role: Role): boolean {
  return OFFICE_ROLES.includes(role);
}

/**
 * The channel §9 names as *primary* for each role — email for office, admin and
 * customer administrators; SMS for site supervisors and drivers.
 *
 * "Primary", not exclusive: the document does not forbid the other channel, and
 * the sign-in screen cannot know the role before the identifier is resolved
 * anyway. So this table is for presentation and defaults, never a gate.
 */
export const ROLE_PRIMARY_CHANNEL: Record<Role, AuthChannel> = {
  'super-admin': 'email',
  operations: 'email',
  'office-staff': 'email',
  allocator: 'email',
  driver: 'sms',
  'customer-administrator': 'email',
  'customer-site-supervisor': 'sms',
};

/** Length of the one-time code. Matt's SMS wording says "6-digit code". */
export const OTP_CODE_LENGTH = 6;

/** Australian mobile, any of `0412345678`, `+61412345678`, `0412 345 678`. */
const AU_MOBILE = /^(?:\+?61|0)4\d{8}$/;

/** Strip the spaces, brackets and hyphens people type on a phone keypad. */
export function normaliseMobile(value: string): string {
  const digits = value.replace(/[\s()-]/g, '');
  if (digits.startsWith('+61')) return `0${digits.slice(3)}`;
  if (digits.startsWith('61') && digits.length === 11) return `0${digits.slice(2)}`;
  return digits;
}

/**
 * The same mobile in E.164, for a vendor that will not accept anything else.
 *
 * ── Why this is separate from `normaliseMobile` ───────────────────────────
 * They answer different questions and both answers are needed. `normaliseMobile`
 * produces the STORAGE form — `0412345678` — which is what a user typed, what
 * an operator recognises on screen, and what the unique index on the users
 * collection is built from. Changing it to E.164 would silently fail to match
 * every mobile already in the database.
 *
 * E.164 is the WIRE form, required by ClickSend and rejected without it.
 * Keeping the two apart means the display and the lookup never change shape
 * just because a messaging vendor did.
 *
 * ⚠️ Australia only, which is the whole customer base. A number that does not
 * look like an Australian mobile is returned untouched rather than guessed at:
 * a mangled international number fails at the vendor with a clear error, while
 * a wrongly-prefixed one is delivered to a stranger.
 */
export function toE164Mobile(value: string): string {
  const local = normaliseMobile(value);
  if (!AU_MOBILE.test(local)) return local;

  // `normaliseMobile` has already reduced every accepted form to `04xxxxxxxx`,
  // so dropping the trunk zero is all that is left.
  return `+61${local.slice(1)}`;
}

export function looksLikeEmail(value: string): boolean {
  return value.includes('@');
}

export function isAustralianMobile(value: string): boolean {
  return AU_MOBILE.test(normaliseMobile(value));
}

/** Which channel an identifier implies, before any user record is resolved. */
export function channelForIdentifier(value: string): AuthChannel {
  return looksLikeEmail(value) ? 'email' : 'sms';
}

/**
 * One field accepts both, because the screen cannot know the role yet. The
 * message names both options — a site supervisor in the rain should not have to
 * guess which one this box wants.
 */
export const AuthIdentifierSchema = z
  .string()
  .trim()
  .min(1, 'Enter your email address or mobile number')
  .refine(
    (value) =>
      looksLikeEmail(value) ? z.email().safeParse(value).success : isAustralianMobile(value),
    'Enter a valid email address or Australian mobile number, e.g. 0412 345 678',
  )
  .meta({ id: 'AuthIdentifier' });

export const OtpRequestSchema = z
  .object({ identifier: AuthIdentifierSchema })
  .meta({ id: 'OtpRequest' });

/**
 * What the server returns after sending a code.
 *
 * `sentTo` is deliberately MASKED. It has to be shown — a supervisor with two
 * numbers needs to know which phone to look at — but echoing the full address
 * back to an unauthenticated caller turns the form into an enumeration oracle.
 */
export const OtpChallengeSchema = z
  .object({
    challengeId: z.string().min(1),
    channel: AuthChannelSchema,
    sentTo: z
      .string()
      .min(1)
      .describe('Masked destination, e.g. "•••• 678" or "m•••@iplasta.com.au"'),
    expiresAt: IsoDateTimeSchema,
    resendAvailableAt: IsoDateTimeSchema,
    attemptsRemaining: z.number().int().nonnegative(),
    /**
     * ⚠️ NON-PRODUCTION ONLY. The code itself, present only when the server sets
     * `AUTH_REVEAL_OTP_CODE=true`, which it cannot do in production.
     *
     * It exists so a client developer can sign in against a shared environment
     * whose stub mail and SMS providers only ever write the code to the server
     * log. Treat it as absent: a client that requires it will stop working the
     * moment it points at a real deployment.
     */
    devCode: z
      .string()
      .nullish()
      .describe('The sign-in code. Non-production environments only; never present in production.'),
    /**
     * `second-factor` when the code follows a correct staff PASSWORD (2 Nov) —
     * the screen then offers "Trust this PC for 7 days". Absent on an ordinary
     * code sign-in, which is how every client already reads it.
     */
    purpose: z.enum(['sign-in', 'second-factor']).optional(),
  })
  .meta({ id: 'OtpChallenge' });

export const OtpVerifySchema = z
  .object({
    challengeId: z.string().min(1),
    code: z
      .string()
      .trim()
      .regex(
        new RegExp(`^\\d{${String(OTP_CODE_LENGTH)}}$`),
        `Enter the ${String(OTP_CODE_LENGTH)}-digit code`,
      ),
    /**
     * "Trust this PC for 7 days" (Matt, 2 Nov). Honoured only on a
     * second-factor challenge — a code alone never earns a trusted device.
     */
    trustDevice: z.boolean().optional(),
  })
  .meta({ id: 'OtpVerify' });

/* ── Staff passwords (Matt, 2 Nov) ──────────────────────────────────────── */

/** How long a ticked "Trust this PC" skips the emailed code. Matt's figure. */
export const TRUSTED_DEVICE_DAYS = 7;
export const STAFF_PASSWORD_MIN_LENGTH = 10;

/**
 * Passwords long enough to pass the length rule and still the first a guesser
 * tries. Compared lowercased. Short on purpose: the length rule does most of
 * the work, and this catches the handful that defeat it.
 */
const COMMON_PASSWORDS = new Set([
  '1234567890',
  '0123456789',
  '12345678910',
  'qwertyuiop',
  'asdfghjkl;',
  '1qaz2wsx3edc',
  'password12',
  'password123',
  'password1!',
  'passw0rd123',
  'iloveyou12',
  'welcome123',
  'welcome2026',
  'letmein123',
  'changeme123',
  'admin12345',
  'administrator',
  'qwerty1234',
  'qwerty123456',
  'abcdefghij',
  'abc1234567',
  'football123',
  'monkey1234',
  'sunshine123',
  'plastago123',
  'plastago2026',
  'plasterboard',
  'plasterboard1',
]);

/**
 * A staff password (Matt, 2 Nov; the user chose NIST's rule, 3 Nov): at least
 * ten characters, no forced mix of symbols — length beats complexity — and
 * not one of the passwords everybody tries first. That it is not the person's
 * own email is checked where the email is known, in the service.
 */
export const StaffPasswordSchema = z
  .string()
  .min(
    STAFF_PASSWORD_MIN_LENGTH,
    `Use at least ${String(STAFF_PASSWORD_MIN_LENGTH)} characters — a short phrase works well`,
  )
  .max(128, 'Keep it under 128 characters')
  .refine(
    (value) => !COMMON_PASSWORDS.has(value.toLowerCase()) && !/^(.)\1+$/.test(value),
    'That password is too easy to guess — choose something less common',
  )
  .meta({ id: 'StaffPassword' });

/** Step one of a staff sign-in. The password is checked, never stored or echoed. */
export const PasswordSignInSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email('Enter your work email address')),
    // Any length here: an old or wrong password is a wrong password, not a form error.
    password: z.string().min(1, 'Enter your password').max(128),
  })
  .meta({ id: 'PasswordSignIn' });

/**
 * What a correct password leads to: the emailed code, or — on a PC trusted in
 * the last seven days — straight in.
 */
export const PasswordSignInResultSchema = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('code-sent'), challenge: OtpChallengeSchema }),
    z.object({ status: z.literal('signed-in'), session: z.lazy(() => SessionSchema) }),
  ])
  .meta({ id: 'PasswordSignInResult' });

/** "Forgot password?" — and how existing staff set their first one. */
export const ForgotPasswordSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email('Enter your work email address')),
  })
  .meta({ id: 'ForgotPassword' });

/** The secret in a set-password link: 32 random bytes, base64url. */
export const PasswordLinkTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'This link is not complete — open it from the email again')
  .meta({ id: 'PasswordLinkToken' });

/** What a valid link is for, so the page can say "set" or "reset" and greet them. */
export const PasswordLinkStatusSchema = z
  .object({
    purpose: z.enum(['set', 'reset']),
    name: z.string(),
    expiresAt: IsoDateTimeSchema,
  })
  .meta({ id: 'PasswordLinkStatus' });

export const SetPasswordSchema = z
  .object({
    token: PasswordLinkTokenSchema,
    password: StaffPasswordSchema,
  })
  .meta({ id: 'SetPassword' });

/**
 * The signed-in user.
 *
 * `brandIds` is present because brand is a first-class dimension, not a setting
 * (M1.1) — EasyLift is operationally live today. `accountId` is set only for the
 * two customer roles: it scopes the portal to one account (M1.5).
 *
 * ── One person, several roles ─────────────────────────────────────────────
 * Matt, 27:01: *"if we have a driver that calls in sick he'll take over for them
 * for the day, so **yes, he can be a driver and an allocator at the same
 * time**."*
 *
 * So `roles` is everything this person may do and `role` is what they are doing
 * right now. Two fields rather than one because the surfaces are mutually
 * exclusive: an allocator's board and a driver's run sheet are different
 * applications, and rendering both at once is not a coherent screen. The active
 * role decides which one they are looking at; switching is explicit.
 *
 * ⚠️ `role` must always be a member of `roles` — see `hasRole`. Permission
 * checks read `role`, so a stale active role is a privilege bug, not a display
 * bug.
 */
export const AuthenticatedUserSchema = z
  .object({
    id: ObjectIdSchema,
    name: z.string().min(1),
    email: z.email().nullable(),
    mobile: z.string().nullable(),
    /** What they are doing right now. Always one of `roles`. */
    role: RoleSchema,
    /** Everything they are allowed to do. Usually one entry. */
    roles: z.array(RoleSchema).min(1),
    jobTitle: z.string().nullable(),
    brandIds: z.array(z.string().min(1)),
    accountId: ObjectIdSchema.nullable(),
    lastSignedInAt: IsoDateTimeSchema.nullable(),
  })
  .meta({ id: 'AuthenticatedUser' });

/**
 * Session metadata the UI is allowed to see.
 *
 * No tokens here on purpose: web auth is a short-lived JWT in an httpOnly
 * cookie (§6A.1), so the browser must never be able to read it. `expiresAt`
 * exists so the UI can warn before it lapses rather than failing a save.
 */
export const SessionSchema = z
  .object({
    user: AuthenticatedUserSchema,
    issuedAt: IsoDateTimeSchema,
    expiresAt: IsoDateTimeSchema,
  })
  .meta({ id: 'Session' });

export type OtpRequest = z.infer<typeof OtpRequestSchema>;
export type OtpChallenge = z.infer<typeof OtpChallengeSchema>;
export type OtpVerify = z.infer<typeof OtpVerifySchema>;
export type PasswordSignIn = z.infer<typeof PasswordSignInSchema>;
export type PasswordSignInResult = z.infer<typeof PasswordSignInResultSchema>;
export type ForgotPassword = z.infer<typeof ForgotPasswordSchema>;
export type PasswordLinkStatus = z.infer<typeof PasswordLinkStatusSchema>;
export type SetPassword = z.infer<typeof SetPasswordSchema>;
export type AuthenticatedUser = z.infer<typeof AuthenticatedUserSchema>;
export type Session = z.infer<typeof SessionSchema>;
