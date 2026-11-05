import type { EmailTemplateKey } from '@plastago/shared';

/**
 * The edited templates, held in memory (Matt, 2 Nov).
 *
 * ── Why in memory, not read per email ──────────────────────────────────────
 * The email builders are plain synchronous functions called from twenty
 * places, several of them inside a transaction or a notification fan-out. A
 * database read per email would make every one of them async for the sake of
 * a few rows that change a few times a year.
 *
 * So the email-templates domain loads them at boot, reloads after every save,
 * and refreshes once a minute in case another API instance saved one. Until
 * the first load — and in every test — this is empty, and every email uses
 * its built-in wording.
 */

export interface TemplateOverride {
  subject: string;
  body: string;
  buttonLabel: string | null;
}

let overrides: ReadonlyMap<EmailTemplateKey, TemplateOverride> = new Map();

export function setTemplateOverrides(next: ReadonlyMap<EmailTemplateKey, TemplateOverride>): void {
  overrides = next;
}

export function templateOverride(key: EmailTemplateKey): TemplateOverride | undefined {
  return overrides.get(key);
}
