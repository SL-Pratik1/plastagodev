import { ROLE_LABELS, type Role } from '@plastago/shared';
import { publicUrlFor } from '../config/env.js';
import { renderTemplate } from './email-templates/render.js';
import type { OutboundEmail } from './messaging.js';
import { signInUrl } from './notice-messages.js';

/**
 * The emails behind office staff passwords (Matt, 2 Nov).
 *
 * ⚠️ The set-password link carries its secret in the URL FRAGMENT (`#…`), not
 * the query string. A fragment is never sent to a server — so the secret does
 * not land in the static host's access log, or in a `Referer` header sent to
 * whatever the page loads next. The page reads it from `location.hash`.
 */

/** Where a link lands: the console's own set-password page. */
export function passwordLinkUrl(token: string): string {
  return `${publicUrlFor('admin')}/auth/set-password#${token}`;
}

/** The console's "Forgot password?" page — where a link is asked for. */
export function forgotPasswordUrl(): string {
  return `${publicUrlFor('admin')}/auth/forgot-password`;
}

/** "Forgot password?" — and an existing staff member setting their first one. */
export function buildPasswordLinkEmail(
  to: string,
  context: { name: string; url: string; purpose: 'set' | 'reset'; minutes: number },
): OutboundEmail {
  return {
    to,
    ...renderTemplate('password-link', {
      values: {
        name: context.name,
        action: context.purpose === 'set' ? 'set your password' : 'reset your password',
        actionTitle: context.purpose === 'set' ? 'Set' : 'Reset',
        minutes: context.minutes,
      },
      buttonUrl: context.url,
    }),
  };
}

/**
 * The invitation for a new OFFICE user: set a password, rather than "we will
 * send you a code" — which is what drivers and customers are still told.
 */
export function buildStaffInviteEmail(
  to: string,
  context: { name: string; invitedBy: string; role: Role; url: string; hours: number },
): OutboundEmail {
  return {
    to,
    ...renderTemplate('staff-invite', {
      values: {
        name: context.name,
        invitedBy: context.invitedBy,
        role: ROLE_LABELS[context.role],
        email: to,
        hours: context.hours,
      },
      buttonUrl: context.url,
    }),
  };
}

/** Sent after any password change — the owner's one chance to notice one they did not make. */
export function buildPasswordChangedEmail(to: string, context: { name: string }): OutboundEmail {
  return { to, ...renderTemplate('password-changed', { values: { name: context.name } }) };
}

/**
 * Five wrong passwords in a row. The screen says only "email or password is
 * incorrect" — to say "locked" would confirm the account exists to whoever is
 * guessing — so the owner hears it here instead.
 */
export function buildAccountLockedEmail(
  to: string,
  context: { name: string; minutes: number; resetUrl: string },
): OutboundEmail {
  return {
    to,
    ...renderTemplate('account-locked', {
      values: { name: context.name, minutes: context.minutes },
      buttonUrl: context.resetUrl,
    }),
  };
}

/**
 * An office account asked for a code alone — on the portal's or the driver
 * app's code screen. No code is sent (it would open nothing); this says where
 * to go instead. The response to the form is the same as for any address, so
 * only the inbox owner learns this is a staff account.
 */
export function buildUsePasswordEmail(to: string, context: { name: string }): OutboundEmail {
  return {
    to,
    ...renderTemplate('use-password', {
      values: { name: context.name, forgotPasswordLink: forgotPasswordUrl() },
      buttonUrl: signInUrl('admin'),
    }),
  };
}
