import type { EmailTemplateKey } from '@plastago/shared';
import { templateDefinition } from './catalogue.js';

/**
 * How each email is SENT, apart from its wording (Matt, 16 Nov):
 *  • "I need the ability to turn notifications on and off using a toggle switch"
 *  • "I need a toggle switch for each email notification as to whether to keep
 *    a copy of the sent email"
 *
 * A kept copy is Microsoft 365's own: the message is saved in the Sent Items
 * of the mailbox it went out from (`saveToSentItems`). Nothing is stored here.
 *
 * ── Held in memory, like the edited wording ───────────────────────────────
 * The email builders are synchronous, so the choices are loaded by the
 * email-templates domain at boot, after every change, and once a minute —
 * the same as `overrides.ts`. Until then, and in every test, each email does
 * what it did before these switches existed: sent, and copied only from the
 * accounts mailbox.
 */

export interface SendChoice {
  /** Null: nobody has chosen — the email's default applies. */
  keepCopy: boolean | null;
  enabled: boolean | null;
}

/**
 * Never kept, whatever is chosen: each carries a one-time sign-in code or a
 * set-password link, and a copy in a shared mailbox would let anybody who reads
 * it sign in as somebody else. The footer is not an email of its own.
 */
const NEVER_KEPT: ReadonlySet<EmailTemplateKey> = new Set<EmailTemplateKey>([
  'footer',
  'sign-in-code',
  'password-link',
  'staff-invite',
]);

/**
 * Kept until somebody says otherwise — what happened before the switch: the
 * invoice and the PO request go from the accounts mailbox, and the accounts
 * team reads them beside the replies. Every other email was not kept.
 */
const KEPT_BY_DEFAULT: ReadonlySet<EmailTemplateKey> = new Set<EmailTemplateKey>([
  'invoice',
  'po-request',
]);

let choices: ReadonlyMap<EmailTemplateKey, SendChoice> = new Map();

export function setSendChoices(next: ReadonlyMap<EmailTemplateKey, SendChoice>): void {
  choices = next;
}

/* ── Keep a copy ─────────────────────────────────────────────────────────── */

/** Whether this email may keep a copy at all. */
export function canKeepCopy(key: EmailTemplateKey): boolean {
  return !NEVER_KEPT.has(key);
}

/** What this email does when nobody has chosen. */
export function keepCopyDefault(key: EmailTemplateKey): boolean {
  return canKeepCopy(key) && KEPT_BY_DEFAULT.has(key);
}

/** Whether a copy of this email is kept — the choice, else the default. */
export function keepsCopy(key: EmailTemplateKey): boolean {
  if (!canKeepCopy(key)) return false;
  return choices.get(key)?.keepCopy ?? keepCopyDefault(key);
}

/* ── On / off ────────────────────────────────────────────────────────────── */

/**
 * Whether this email may be switched off. Never the sign-in and access ones —
 * the sign-in code, the invitations, the password links and the security
 * notices: switched off, people could not get in, or would not hear that
 * somebody else had. The footer is not an email of its own.
 */
export function canSwitchOff(key: EmailTemplateKey): boolean {
  return key !== 'footer' && templateDefinition(key).group !== 'security';
}

/** Whether this email is switched off — nothing is sent while it is. */
export function isSwitchedOff(key: EmailTemplateKey): boolean {
  if (!canSwitchOff(key)) return false;
  return choices.get(key)?.enabled === false;
}
