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
  canKeepCopy,
  canSwitchOff,
  keepCopyDefault,
  setSendChoices,
  type SendChoice,
} from '../../integrations/email-templates/send-settings.js';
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
import {
  emailTemplateRepository,
  type StoredEmailTemplate,
  type StoredSendSetting,
} from './email-template.repository.js';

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
    const [stored, sending] = await readAll();
    return EMAIL_TEMPLATE_KEYS.map((key) => toTemplate(key, stored.get(key), sending.get(key)));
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

  /**
   * The "Keep a copy" switch (Matt, 16 Nov): whether each one sent is saved
   * in the Sent Items of the mailbox it goes from. Separate from the wording —
   * "Reset to default" never touches it.
   */
  async setKeepCopy(
    key: EmailTemplateKey,
    keepCopy: boolean,
    caller: Caller,
  ): Promise<EmailTemplate> {
    assertSuperAdmin(caller);
    if (keepCopy && !canKeepCopy(key)) {
      throw AppError.validation(
        key === 'footer'
          ? 'The footer is part of every email, not an email of its own'
          : 'This email carries a one-time sign-in code or link, so a copy is never kept',
        [{ path: 'keepCopy', message: 'A copy of this email cannot be kept' }],
      );
    }
    await emailTemplateRepository.saveSendSetting(
      key,
      { keepCopy },
      { userId: caller.userId, name: caller.name },
    );
    log.info({ key, keepCopy, by: caller.name }, 'email keep-a-copy changed');
    return this.reloadAndRead(key);
  },

  /**
   * The On/Off switch (Matt, 16 Nov: "turn notifications on and off using a
   * toggle switch"). Off means nothing is sent — the sending service records
   * each one as skipped, so "why did they not hear?" has an answer.
   *
   * The sign-in and access emails cannot be switched off: people would be
   * locked out, or not told that somebody else had changed their password.
   */
  async setEnabled(key: EmailTemplateKey, enabled: boolean, caller: Caller): Promise<EmailTemplate> {
    assertSuperAdmin(caller);
    if (!enabled && !canSwitchOff(key)) {
      throw AppError.validation(
        key === 'footer'
          ? 'The footer is part of every email, not an email of its own'
          : 'This email lets people sign in or keeps their account safe, so it is always sent',
        [{ path: 'enabled', message: 'This email cannot be switched off' }],
      );
    }
    await emailTemplateRepository.saveSendSetting(
      key,
      { enabled },
      { userId: caller.userId, name: caller.name },
    );
    log.info({ key, enabled, by: caller.name }, enabled ? 'email switched on' : 'email switched off');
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
        // A test is never kept, whatever the email's own switch says.
        keepCopy: false,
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

  /** Loads every edit — and every "Keep a copy" choice — into memory, where the builders read them. */
  async loadOverrides(): Promise<void> {
    const [stored, sending] = await Promise.all([
      emailTemplateRepository.list(),
      emailTemplateRepository.listSendSettings(),
    ]);
    setSendChoices(
      new Map<EmailTemplateKey, SendChoice>(
        sending.map((row) => [row.key, { keepCopy: row.keepCopy, enabled: row.enabled }]),
      ),
    );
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
    const [stored, sending] = await readAll();
    return toTemplate(key, stored.get(key), sending.get(key));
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
  // The words only: whether a copy is kept is not part of what the email says.
  const { subject, html, text: plainText } = renderTemplate(
    key,
    sampleFill(key, `${publicUrlFor('portal')}/portal`),
    text,
  );
  return { subject, html, text: plainText };
}

async function readAll(): Promise<
  [Map<EmailTemplateKey, StoredEmailTemplate>, Map<EmailTemplateKey, StoredSendSetting>]
> {
  const [stored, sending] = await Promise.all([
    emailTemplateRepository.list(),
    emailTemplateRepository.listSendSettings(),
  ]);
  return [byKey(stored), new Map(sending.map((row) => [row.key, row]))];
}

function byKey(rows: StoredEmailTemplate[]): Map<EmailTemplateKey, StoredEmailTemplate> {
  return new Map(rows.map((row) => [row.key, row]));
}

function toTemplate(
  key: EmailTemplateKey,
  stored: StoredEmailTemplate | undefined,
  sending: StoredSendSetting | undefined,
): EmailTemplate {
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
    keepCopy: canKeepCopy(key) ? (sending?.keepCopy ?? keepCopyDefault(key)) : false,
    keepCopyDefault: keepCopyDefault(key),
    keepCopyLocked: !canKeepCopy(key),
    enabled: canSwitchOff(key) ? (sending?.enabled ?? true) : true,
    enabledLocked: !canSwitchOff(key),
  };
}
