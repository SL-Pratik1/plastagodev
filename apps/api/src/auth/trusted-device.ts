import { TRUSTED_DEVICE_DAYS } from '@plastago/shared';
import { createHash, randomBytes } from 'node:crypto';
import { env, isProduction } from '../config/env.js';
import { passwordRepository } from '../domains/auth/password.repository.js';

/**
 * "Trust this PC for 7 days" (Matt, 2 Nov) — the cookie and its record.
 *
 * The browser keeps 32 random bytes in an httpOnly cookie the page cannot
 * read; `trusteddevices` keeps only their SHA-256 and whose they are. A trusted
 * PC still needs the PASSWORD — it skips only the emailed code — and it is
 * forgotten the moment the password changes.
 */

export const TRUSTED_DEVICE_COOKIE = 'plastago.trusted_device';
const MAX_AGE_SECONDS = TRUSTED_DEVICE_DAYS * 24 * 60 * 60;

/** SHA-256, hex — how every secret of ours is looked up. Not for passwords: those are scrypt. */
export function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** 32 random bytes, base64url — the secret behind a link or a trusted PC. */
export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Trusts this browser for one person, and returns the `Set-Cookie` that
 * carries the secret. Same attributes as the session cookie (`better-auth.ts`),
 * so it travels exactly where the session does and nowhere else.
 */
export async function trustThisDevice(
  userId: string,
  context: { ip: string | null; headers: Headers },
): Promise<string> {
  const secret = newSecret();
  await passwordRepository.trustDevice({
    userId,
    tokenHash: digest(secret),
    expiresAt: new Date(Date.now() + MAX_AGE_SECONDS * 1000),
    userAgent: (context.headers.get('user-agent') ?? '').slice(0, 300),
    ip: context.ip,
  });

  const crossSite = env.AUTH_CROSS_SITE_COOKIE;
  return [
    `${TRUSTED_DEVICE_COOKIE}=${secret}`,
    'Path=/',
    `Max-Age=${String(MAX_AGE_SECONDS)}`,
    'HttpOnly',
    `SameSite=${crossSite ? 'None' : 'Lax'}`,
    ...(isProduction || crossSite ? ['Secure'] : []),
  ].join('; ');
}

/** The trusted-PC secret this request carries, if any. */
export function trustedDeviceSecret(headers: Headers): string | null {
  for (const part of (headers.get('cookie') ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === TRUSTED_DEVICE_COOKIE) {
      const secret = value.join('=');
      return /^[A-Za-z0-9_-]{43}$/.test(secret) ? secret : null;
    }
  }
  return null;
}

/**
 * Whether this request comes from a PC this person trusted in the last seven
 * days. Another person's trusted cookie on a shared PC is not theirs.
 */
export async function isTrustedDevice(userId: string, headers: Headers): Promise<boolean> {
  const secret = trustedDeviceSecret(headers);
  if (!secret) return false;

  const device = await passwordRepository.findTrustedDevice(digest(secret), new Date());
  if (!device || device.userId !== userId) return false;

  await passwordRepository.touchTrustedDevice(device.id, new Date());
  return true;
}
