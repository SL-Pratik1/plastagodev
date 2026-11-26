import type { SmsTemplateKey } from '@plastago/shared';
import { smsTemplateDefinition } from './catalogue.js';

/**
 * Each text's on/off switch (Matt, 16 Nov: "I need the ability to turn
 * notifications on and off using a toggle switch").
 *
 * Held in memory like the edited wording (`overrides.ts`): the builders are
 * synchronous, so the sms-templates domain loads the switches at boot, after
 * every change and once a minute. Until then, and in every test, every text
 * is sent — what happened before the switch existed.
 */

let switchedOff: ReadonlySet<SmsTemplateKey> = new Set();

export function setSmsSwitchedOff(next: ReadonlySet<SmsTemplateKey>): void {
  switchedOff = next;
}

/**
 * Whether this text may be switched off. Never the sign-in ones — the code
 * and the invitation: switched off, a driver or a site supervisor could not
 * get in at all.
 */
export function canSwitchOffSms(key: SmsTemplateKey): boolean {
  return smsTemplateDefinition(key).group !== 'security';
}

/** Whether this text is switched off — nothing is sent while it is. */
export function isSmsSwitchedOff(key: SmsTemplateKey): boolean {
  return canSwitchOffSms(key) && switchedOff.has(key);
}
