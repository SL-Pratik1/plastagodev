import type { EmailTemplateKey } from '@plastago/shared';
import { env } from '../../config/env.js';
import {
  emailButton,
  emailCode,
  emailLink,
  emailQuote,
  emailShell,
  escapeHtml,
} from '../message-html.js';
import {
  BRAND_TAG,
  tagsOf,
  templateDefinition,
  type TagDefinition,
  type TagKind,
  type TemplateDefinition,
} from './catalogue.js';
import { isSwitchedOff, keepsCopy } from './send-settings.js';
import { templateOverride, type TemplateOverride } from './overrides.js';

/**
 * Turning a template into an email (Matt, 2 Nov).
 *
 * ── The rules, as the Settings screen explains them ────────────────────────
 *  • A blank line starts a new paragraph; a single line break stays one.
 *  • `**bold**` is bold.
 *  • `{{tag}}` is a detail. Its value is escaped — whatever a customer typed
 *    into a site name can never become HTML in somebody's inbox.
 *  • `{{button}}` on its own line is the action button; inside a sentence it
 *    is a plain link with the button's wording.
 *  • A paragraph with a tag that has nothing to show this time is left out.
 *
 * Bold is applied to the TEMPLATE's own text before the values go in, so
 * asterisks in a customer's site name stay asterisks.
 */

export interface TemplateText {
  subject: string;
  body: string;
  buttonLabel: string | null;
}

export interface TemplateFill {
  /** Tag → value. Empty, null or undefined means "nothing to show". */
  values: Readonly<Record<string, string | number | null | undefined>>;
  /** Where the button goes. Null when there is no link this time. */
  buttonUrl?: string | null;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
  /**
   * Keep a copy in the sending mailbox's Sent Items (Matt, 16 Nov) — the
   * office's choice for this email. Every builder spreads this result into
   * the outbound email, so none of them can forget it.
   */
  keepCopy: boolean;
  /**
   * Switched off under Settings → Email templates (Matt, 16 Nov): the sending
   * service records it as skipped and sends nothing. Spread into every
   * outbound email with the rest, like `keepCopy`.
   */
  switchedOff: boolean;
}

const TAG = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;
const BUTTON = 'button';
/** A placeholder no template or value can contain. */
const MARK = '\u0000';

/** The built-in wording, as a template. */
export function defaultTextOf(definition: TemplateDefinition): TemplateText {
  return {
    subject: definition.subject ?? '',
    body: definition.body,
    buttonLabel: definition.buttonLabel,
  };
}

/** What a template says now — the saved edit, or the built-in wording. */
export function currentTextOf(key: EmailTemplateKey): TemplateText {
  return templateOverride(key) ?? defaultTextOf(templateDefinition(key));
}

/**
 * The email, filled in. `text` overrides what is stored — the preview and the
 * test send use it to show an edit that has not been saved.
 */
export function renderTemplate(
  key: EmailTemplateKey,
  fill: TemplateFill,
  text?: TemplateText | TemplateOverride,
): RenderedEmail {
  const definition = templateDefinition(key);
  const template = text ?? currentTextOf(key);
  const values = valuesWithBrand(fill.values);
  const kinds = kindsOf(definition);

  const buttonLabel = plain(template.buttonLabel ?? definition.buttonLabel ?? '', values).trim();
  const button =
    fill.buttonUrl && buttonLabel !== '' ? { url: fill.buttonUrl, label: buttonLabel } : null;

  const html: string[] = [];
  const textParagraphs: string[] = [];
  for (const paragraph of paragraphsOf(template.body)) {
    if (hasEmptyTag(paragraph, values, button !== null)) continue;
    html.push(paragraphHtml(paragraph, values, kinds, button));
    textParagraphs.push(paragraphText(paragraph, values, button));
  }

  const footer = footerOf(key, values);
  return {
    subject: plain(template.subject, values).replace(/\s+/g, ' ').trim(),
    text: [...textParagraphs, ...(footer.text ? [footer.text] : [])].join('\n\n'),
    html: emailShell(html, footer.html),
    keepCopy: keepsCopy(key),
    switchedOff: isSwitchedOff(key),
  };
}

/** The footer, from its own template — and nothing on the footer itself. */
function footerOf(
  key: EmailTemplateKey,
  values: Record<string, string>,
): { html: string; text: string } {
  if (key === 'footer') return { html: '', text: '' };
  const template = currentTextOf('footer');
  const kinds = kindsOf(templateDefinition('footer'));
  const lines = paragraphsOf(template.body).filter((line) => !hasEmptyTag(line, values, false));
  return {
    html: lines.map((line) => paragraphHtml(line, values, kinds, null)).join('<br>'),
    text: lines.map((line) => paragraphText(line, values, null)).join('\n'),
  };
}

/* ── Checking an edit ─────────────────────────────────────────────────────── */

export interface TemplateIssue {
  path: 'subject' | 'body' | 'buttonLabel';
  message: string;
}

/**
 * Everything wrong with an edit, said where it is wrong. Empty when it can
 * be saved.
 */
export function templateIssues(key: EmailTemplateKey, text: TemplateText): TemplateIssue[] {
  const definition = templateDefinition(key);
  const known = new Map(tagsOf(definition).map((tag) => [tag.name, tag]));
  const hasButton = definition.buttonLabel !== null;
  const allowed = [...known.keys(), ...(hasButton ? [BUTTON] : [])].map((name) => `{{${name}}}`);
  const issues: TemplateIssue[] = [];

  const unknown = (field: TemplateIssue['path'], value: string) => {
    for (const name of tagNames(value)) {
      if (!known.has(name) && !(name === BUTTON && hasButton)) {
        issues.push({
          path: field,
          message: `{{${name}}} is not a tag this email has — it can use ${allowed.join(', ')}`,
        });
      }
    }
  };

  if (definition.subject !== null) {
    if (text.subject.trim() === '') {
      issues.push({ path: 'subject', message: 'Write a subject line' });
    }
    unknown('subject', text.subject);
    for (const name of tagNames(text.subject)) {
      const kind = known.get(name)?.kind ?? 'text';
      if (name === BUTTON || kind !== 'text') {
        issues.push({
          path: 'subject',
          message:
            kind === 'code'
              ? `{{${name}}} cannot go in the subject — a subject shows on a locked phone`
              : `{{${name}}} cannot go in the subject — put it in the email itself`,
        });
      }
    }
  }

  unknown('body', text.body);
  for (const name of definition.required) {
    if (!tagNames(text.body).includes(name)) {
      issues.push({
        path: 'body',
        message: `Keep {{${name}}} in the email — without it, it cannot do its job`,
      });
    }
  }

  if (hasButton) {
    const label = text.buttonLabel ?? '';
    if (tagNames(text.body).includes(BUTTON) && label.trim() === '') {
      issues.push({ path: 'buttonLabel', message: 'Write what the button says' });
    }
    unknown('buttonLabel', label);
    for (const name of tagNames(label)) {
      if (name === BUTTON || (known.get(name)?.kind ?? 'text') !== 'text') {
        issues.push({ path: 'buttonLabel', message: `{{${name}}} cannot go on the button` });
      }
    }
  }

  return issues;
}

/** The preview's stand-in values — each tag's sample, and a link for the button. */
export function sampleFill(key: EmailTemplateKey, buttonUrl: string): TemplateFill {
  const definition = templateDefinition(key);
  return {
    values: Object.fromEntries(tagsOf(definition).map((tag) => [tag.name, tag.sample])),
    buttonUrl: definition.buttonLabel === null ? null : buttonUrl,
  };
}

/* ── The pieces ───────────────────────────────────────────────────────────── */

function valuesWithBrand(values: TemplateFill['values']): Record<string, string> {
  const filled: Record<string, string> = { [BRAND_TAG.name]: env.OTP_SENDER_NAME };
  for (const [name, value] of Object.entries(values)) {
    filled[name] = value === null || value === undefined ? '' : String(value);
  }
  return filled;
}

function kindsOf(definition: TemplateDefinition): Map<string, TagKind> {
  return new Map(tagsOf(definition).map((tag: TagDefinition) => [tag.name, tag.kind ?? 'text']));
}

function paragraphsOf(body: string): string[] {
  return body
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '');
}

function tagNames(value: string): string[] {
  return [...value.matchAll(TAG)].map((match) => match[1] ?? '');
}

function hasEmptyTag(
  paragraph: string,
  values: Record<string, string>,
  hasButton: boolean,
): boolean {
  return tagNames(paragraph).some((name) =>
    name === BUTTON ? !hasButton : (values[name] ?? '').trim() === '',
  );
}

/** A subject or a button: values in as they are, no HTML. */
function plain(template: string, values: Record<string, string>): string {
  return template.replace(TAG, (_match, name: string) => values[name] ?? '');
}

function paragraphText(
  paragraph: string,
  values: Record<string, string>,
  button: { url: string; label: string } | null,
): string {
  return paragraph
    .replace(TAG, (_match, name: string) =>
      name === BUTTON ? (button ? `${button.label}: ${button.url}` : '') : (values[name] ?? ''),
    )
    .replace(/\*\*(.+?)\*\*/g, '$1');
}

function paragraphHtml(
  paragraph: string,
  values: Record<string, string>,
  kinds: Map<string, TagKind>,
  button: { url: string; label: string } | null,
): string {
  // A tag on a line of its own is a block: the button, the quoted message, the code.
  const alone = /^\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}$/.exec(paragraph)?.[1];
  if (alone === BUTTON && button) return emailButton(button.url, button.label);
  if (alone !== undefined && alone !== BUTTON) {
    const kind = kinds.get(alone);
    if (kind === 'message') return emailQuote(values[alone] ?? '');
    if (kind === 'code') return emailCode(values[alone] ?? '');
  }

  // Tags out of the way first, so bold and escaping touch only the template's own words.
  const found: string[] = [];
  const marked = paragraph.replace(TAG, (_match, name: string) => {
    found.push(name);
    return `${MARK}${String(found.length - 1)}${MARK}`;
  });

  const shaped = escapeHtml(marked)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');

  return shaped.replace(new RegExp(`${MARK}(\\d+)${MARK}`, 'g'), (_match, index: string) => {
    const name = found[Number(index)] ?? '';
    const value = values[name] ?? '';
    if (name === BUTTON) {
      return button ? `<a href="${escapeHtml(button.url)}">${escapeHtml(button.label)}</a>` : '';
    }
    switch (kinds.get(name)) {
      case 'link':
        return emailLink(value);
      case 'code':
        return `<strong>${escapeHtml(value)}</strong>`;
      case 'message':
        return escapeHtml(value).replace(/\r?\n/g, '<br>');
      default:
        return escapeHtml(value);
    }
  });
}
