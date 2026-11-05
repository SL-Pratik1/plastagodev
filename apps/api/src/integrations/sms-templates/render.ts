import { SMS_TEMPLATE_MAX_SEGMENTS, type SmsTemplateKey } from '@plastago/shared';
import { env, publicUrlFor } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import {
  SMS_BRAND_TAG,
  smsTagsOf,
  smsTemplateDefinition,
  type SmsTagDefinition,
} from './catalogue.js';
import { smsLength, smsSafe, unsendableCharacters } from './gsm.js';
import { smsTemplateOverride } from './overrides.js';

const log = logger.child({ module: 'sms-templates' });

/**
 * Turning a template into a text message (Matt, 5 Nov).
 *
 * ── The rules, as the Settings screen explains them ────────────────────────
 *  • `{{tag}}` is a detail — the site, the job number.
 *  • A line with a tag that has nothing to show this time is left out.
 *  • Lines are joined with a space; a blank line is a real line break.
 *  • Curly quotes, dashes and ² become plain ones, so a text is never cut to
 *    70 characters by one stray character. (The editor refuses anything that
 *    cannot be sent at all, an emoji say.)
 */

export type SmsValues = Readonly<Record<string, string | number | null | undefined>>;

const TAG = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;
/** A web address typed into a text: `https://…`, `www.…`, or a bare `plastago.com.au`. */
const LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|au|io|app|link|ly)\b/i;

/** The built-in wording. */
export function defaultSmsTextOf(key: SmsTemplateKey): string {
  return smsTemplateDefinition(key).body;
}

/** What a text says now — the saved edit, or the built-in wording. */
export function currentSmsTextOf(key: SmsTemplateKey): string {
  return smsTemplateOverride(key) ?? defaultSmsTextOf(key);
}

/**
 * The text, filled in. `text` overrides what is stored — the preview and the
 * test send use it to show an edit that has not been saved.
 */
export function renderSms(
  key: SmsTemplateKey,
  values: SmsValues,
  text: string = currentSmsTextOf(key),
): string {
  const filled = withBrand(values);

  return blocksOf(text)
    .map((lines) =>
      lines
        .filter((line) => !hasEmptyTag(line, filled))
        .map((line) => line.replace(TAG, (_match, name: string) => filled[name] ?? ''))
        .join(' '),
    )
    .map((block) => smsSafe(block).replace(/ {2,}/g, ' ').trim())
    .filter((block) => block !== '')
    .join('\n');
}

/**
 * The Super Admin's own wording for this text, filled in — or null when there
 * is no edit, and the builder sends its built-in text.
 *
 * Also null if every line of the edit was left out this time: an empty text
 * would be refused by the provider and tell nobody anything, so the built-in
 * wording goes instead.
 */
export function editedSms(key: SmsTemplateKey, values: SmsValues): string | null {
  const edit = smsTemplateOverride(key);
  if (edit === undefined) return null;

  const body = renderSms(key, values, edit);
  if (body === '') {
    log.warn({ key }, 'edited SMS came out empty — the built-in wording was sent instead');
    return null;
  }
  return body;
}

/* ── Checking an edit ─────────────────────────────────────────────────────── */

export interface SmsTemplateIssue {
  path: 'body';
  message: string;
}

/** Everything wrong with an edit. Empty when it can be saved. */
export function smsTemplateIssues(key: SmsTemplateKey, body: string): SmsTemplateIssue[] {
  const definition = smsTemplateDefinition(key);
  const known = new Set(smsTagsOf(definition).map((tag) => tag.name));
  const used = tagNames(body);
  const issues: SmsTemplateIssue[] = [];

  const allowed = [...known].map((name) => `{{${name}}}`).join(', ');
  for (const name of new Set(used)) {
    if (!known.has(name)) {
      issues.push({
        path: 'body',
        message: `{{${name}}} is not a tag this text has — it can use ${allowed}`,
      });
    }
  }

  for (const name of definition.required) {
    if (!used.includes(name)) {
      issues.push({
        path: 'body',
        message: `Keep {{${name}}} in the text — without it, it cannot do its job`,
      });
    }
  }

  if (definition.noLinks && LINK.test(body)) {
    issues.push({
      path: 'body',
      message: 'Leave web links out of this text — a sign-in code with a link is what a scam text looks like',
    });
  }

  const unsendable = unsendableCharacters(body);
  if (unsendable.length > 0) {
    issues.push({
      path: 'body',
      message: `${unsendable.map((character) => `“${character}”`).join(' ')} cannot go in a text message — use plain letters and punctuation`,
    });
  }

  if (issues.length === 0) {
    const { segments } = smsLength(renderSms(key, sampleSmsValues(key), body));
    if (segments > SMS_TEMPLATE_MAX_SEGMENTS) {
      issues.push({
        path: 'body',
        message: `With sample details this is ${String(segments)} SMS — keep it to ${String(SMS_TEMPLATE_MAX_SEGMENTS)} or fewer`,
      });
    }
  }

  return issues;
}

/** A tag's stand-in value. A link is the real address it would be on. */
export function smsTagSample(tag: SmsTagDefinition): string {
  return tag.linkOn ? `${publicUrlFor(tag.linkOn)}${tag.sample}` : tag.sample;
}

/** Every tag's stand-in, for the preview and the test send. */
export function sampleSmsValues(key: SmsTemplateKey): Record<string, string> {
  return Object.fromEntries(
    smsTagsOf(smsTemplateDefinition(key)).map((tag) => [tag.name, smsTagSample(tag)]),
  );
}

/* ── The pieces ───────────────────────────────────────────────────────────── */

function withBrand(values: SmsValues): Record<string, string> {
  const filled: Record<string, string> = { [SMS_BRAND_TAG.name]: env.OTP_SENDER_NAME };
  for (const [name, value] of Object.entries(values)) {
    filled[name] = value === null || value === undefined ? '' : String(value);
  }
  return filled;
}

/** Blank lines split the text into blocks; each block is its lines, trimmed. */
function blocksOf(text: string): string[][] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*(?:\n[ \t]*)+/)
    .map((block) =>
      block
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== ''),
    )
    .filter((lines) => lines.length > 0);
}

function tagNames(value: string): string[] {
  return [...value.matchAll(TAG)].map((match) => match[1] ?? '');
}

function hasEmptyTag(line: string, values: Record<string, string>): boolean {
  return tagNames(line).some((name) => (values[name] ?? '').trim() === '');
}
