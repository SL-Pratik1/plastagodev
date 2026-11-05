import {
  EMAIL_TEMPLATE_KEYS,
  type EmailPreview,
  type EmailTemplate,
  type EmailTemplateKey,
  type EmailTemplateWrite,
  type Role,
} from '@plastago/shared';
import { publicUrlFor } from '../../config/env.js';
import { tagsOf, templateDefinition } from '../../integrations/email-templates/catalogue.js';
import {
  setTemplateOverrides,
  type TemplateOverride,
} from '../../integrations/email-templates/overrides.js';
import {
  defaultTextOf,
  renderTemplate,
  sampleFill,
  templateIssues,
} from '../../integrations/email-templates/render.js';
import { getMailer } from '../../integrations/messaging.js';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { authRepository } from '../auth/auth.repository.js';
import { emailTemplateRepository, type StoredEmailTemplate } from './email-template.repository.js';

const log = logger.child({ module: 'email-templates' });

/**
 * Email templates (Matt, 2 Nov: "Ability to edit all outgoing email
 * templates").
 *
 * ── Who may do what ─────────────────────────────────────────────────────────
 * A Super Admin — the wording reaches every customer, and a sign-in email
 * worded wrongly can lock people out. The route says so and this says it
 * again (§6A double gate).
 *
 * ── How an edit reaches an email ───────────────────────────────────────────
 * The builders read edits from memory (`integrations/email-templates/
 * overrides.ts`). Every save and reset reloads it at once; a timer reloads it
 * every minute, in case another API instance saved one.
 */

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
}

/** How often edits saved elsewhere are picked up. */
const REFRESH_MS = 60_000;

export const emailTemplateService = {
  async list(caller: Caller): Promise<EmailTemplate[]> {
    assertSuperAdmin(caller);
    const stored = byKey(await emailTemplateRepository.list());
    return EMAIL_TEMPLATE_KEYS.map((key) => toTemplate(key, stored.get(key)));
  },

  async save(
    key: EmailTemplateKey,
    input: EmailTemplateWrite,
    caller: Caller,
  ): Promise<EmailTemplate> {
    assertSuperAdmin(caller);
    assertValid(key, input);
    await emailTemplateRepository.save(key, normalised(key, input), caller.name);
    log.info({ key, by: caller.name }, 'email template saved');
    return this.reloadAndRead(key);
  },

  async reset(key: EmailTemplateKey, caller: Caller): Promise<EmailTemplate> {
    assertSuperAdmin(caller);
    await emailTemplateRepository.remove(key);
    log.info({ key, by: caller.name }, 'email template reset to its default');
    return this.reloadAndRead(key);
  },

  /** The edit as it would be sent, with sample details — saved or not. */
  preview(key: EmailTemplateKey, input: EmailTemplateWrite, caller: Caller): EmailPreview {
    assertSuperAdmin(caller);
    assertValid(key, input);
    return renderSample(key, normalised(key, input));
  },

  /** The edit, with sample details, to the Super Admin's own inbox. */
  async sendTest(
    key: EmailTemplateKey,
    input: EmailTemplateWrite,
    caller: Caller,
  ): Promise<{ sentTo: string }> {
    assertSuperAdmin(caller);
    assertValid(key, input);

    const user = await authRepository.findUserById(caller.userId);
    if (!user?.email) {
      throw AppError.validation('Your account has no email address to send a test to');
    }

    const email = renderSample(key, normalised(key, input));
    try {
      await getMailer().send({
        to: user.email,
        // Marked, so a test is never mistaken for a real notice in a shared inbox.
        subject: `[Test] ${email.subject || templateDefinition(key).label}`,
        text: email.text,
        html: email.html,
      });
    } catch (error) {
      log.warn({ key, err: error }, 'test email failed');
      throw AppError.dependencyUnavailable(
        'The test email could not be sent — try again in a minute',
      );
    }

    log.info({ key, to: user.email }, 'test email sent');
    return { sentTo: user.email };
  },

  /** Loads every edit into memory, where the email builders read it. */
  async loadOverrides(): Promise<void> {
    const stored = await emailTemplateRepository.list();
    setTemplateOverrides(
      new Map<EmailTemplateKey, TemplateOverride>(
        stored.map((row) => [
          row.key,
          { subject: row.subject, body: row.body, buttonLabel: row.buttonLabel },
        ]),
      ),
    );
  },

  /**
   * At boot: load now, then once a minute. Never fatal — an email sent with
   * its built-in wording is better than an API that will not start.
   */
  startRefreshing(): void {
    const refresh = () => {
      this.loadOverrides().catch((error: unknown) => {
        log.warn({ err: error }, 'could not load the email templates — built-in wording in use');
      });
    };
    refresh();
    setInterval(refresh, REFRESH_MS).unref();
  },

  async reloadAndRead(key: EmailTemplateKey): Promise<EmailTemplate> {
    await this.loadOverrides();
    const stored = byKey(await emailTemplateRepository.list());
    return toTemplate(key, stored.get(key));
  },
};

/* ── Pieces ─────────────────────────────────────────────────────────────── */

function assertSuperAdmin(caller: Caller): void {
  if (!caller.roles.includes('super-admin')) {
    throw AppError.forbidden('Only a super admin can change the email templates');
  }
}

function assertValid(key: EmailTemplateKey, input: EmailTemplateWrite): void {
  const issues = templateIssues(key, normalised(key, input));
  if (issues.length > 0) {
    throw AppError.validation(issues[0]?.message ?? 'Check the email', issues);
  }
}

/** The footer has no subject; an email with no button has no button wording. */
function normalised(key: EmailTemplateKey, input: EmailTemplateWrite): EmailTemplateWrite {
  const definition = templateDefinition(key);
  return {
    subject: definition.subject === null ? '' : input.subject,
    body: input.body,
    buttonLabel: definition.buttonLabel === null ? null : (input.buttonLabel ?? ''),
  };
}

function renderSample(key: EmailTemplateKey, text: EmailTemplateWrite): EmailPreview {
  return renderTemplate(key, sampleFill(key, `${publicUrlFor('portal')}/portal`), text);
}

function byKey(rows: StoredEmailTemplate[]): Map<EmailTemplateKey, StoredEmailTemplate> {
  return new Map(rows.map((row) => [row.key, row]));
}

function toTemplate(key: EmailTemplateKey, stored: StoredEmailTemplate | undefined): EmailTemplate {
  const definition = templateDefinition(key);
  const defaults = defaultTextOf(definition);
  return {
    key,
    group: definition.group,
    label: definition.label,
    sentWhen: definition.sentWhen,
    tags: tagsOf(definition).map((tag) => ({
      name: tag.name,
      label: tag.label,
      sample: tag.sample,
      optional: tag.optional ?? false,
      inSubject: (tag.kind ?? 'text') === 'text',
    })),
    required: [...definition.required],
    hasButton: definition.buttonLabel !== null,
    hasSubject: definition.subject !== null,
    current: stored
      ? { subject: stored.subject, body: stored.body, buttonLabel: stored.buttonLabel }
      : defaults,
    defaults,
    edited: stored !== undefined,
    updatedAt: stored ? stored.updatedAt.toISOString() : null,
    updatedBy: stored?.updatedBy ?? null,
  };
}
