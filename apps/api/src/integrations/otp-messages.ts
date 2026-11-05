import { env } from '../config/env.js';
import { renderTemplate } from './email-templates/render.js';
import type { OutboundEmail, OutboundSms } from './messaging.js';
import { editedSms } from './sms-templates/render.js';

/**
 * The words a person actually receives when they sign in.
 *
 * Kept in one file, away from the auth service, for the same reason the web app
 * keeps `auth-messages.ts` away from its service layer: this is copy, it will
 * be revised by someone who is not editing business logic that day, and it
 * should be reviewable without reading a state machine.
 *
 * Three rules these messages follow:
 *
 *  1. **No links.** A sign-in message containing a clickable link trains the
 *     recipient to click links in sign-in messages, which is precisely the
 *     behaviour a phishing campaign needs. The code is typed into a page the
 *     user already has open.
 *  2. **Name the expiry.** "Expires in 5 minutes" prevents the support call
 *     that starts "I got a code yesterday and it won't work".
 *  3. **Say what to do if it wasn't them.** For a driver whose number is on a
 *     job sheet, an unexpected code is the first sign of a problem.
 */

function minutesFrom(seconds: number): number {
  return Math.max(1, Math.round(seconds / 60));
}

export function buildOtpEmail(to: string, code: string): OutboundEmail {
  return {
    to,
    /*
     * The wording is a template (Matt, 2 Nov). Two rules from above are kept
     * by the template check rather than by hand: `{{code}}` must stay in the
     * email, and may never go in the subject — a lock-screen preview is
     * readable by anyone holding the phone.
     */
    ...renderTemplate('sign-in-code', {
      values: { code, minutes: minutesFrom(env.OTP_TTL_SECONDS) },
    }),
  };
}

export function buildOtpSms(to: string, code: string): OutboundSms {
  const brand = env.OTP_SENDER_NAME;
  const minutes = minutesFrom(env.OTP_TTL_SECONDS);

  // The Super Admin's own wording (Matt, 5 Nov). It must keep {{code}} and may
  // not carry a link — rule 1 above — which the template check enforces.
  const edited = editedSms('sign-in-code', { code, minutes });
  if (edited !== null) return { to, body: edited };

  // One segment (≤160 GSM-7 characters) so it arrives as a single message and
  // is billed once. Measured, not assumed — see the test.
  return {
    to,
    body:
      `${brand}: your sign-in code is ${code}. ` +
      `Expires in ${String(minutes)} min. Never share it.`,
  };
}
