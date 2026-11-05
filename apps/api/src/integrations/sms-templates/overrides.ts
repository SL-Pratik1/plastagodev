import type { SmsTemplateKey } from '@plastago/shared';

/**
 * The edited texts, held in memory (Matt, 5 Nov).
 *
 * Same reasoning as the email templates' `overrides.ts`: the SMS builders are
 * plain synchronous functions called from inside notification fan-outs and the
 * sign-in flow, and a database read per text would make every one of them
 * async for a few rows that change a few times a year.
 *
 * So the sms-templates domain loads them at boot, reloads after every save,
 * and refreshes once a minute in case another API instance saved one. Until
 * the first load — and in every test — this is empty, and every text uses its
 * built-in wording.
 */

let overrides: ReadonlyMap<SmsTemplateKey, string> = new Map();

export function setSmsTemplateOverrides(next: ReadonlyMap<SmsTemplateKey, string>): void {
  overrides = next;
}

export function smsTemplateOverride(key: SmsTemplateKey): string | undefined {
  return overrides.get(key);
}
