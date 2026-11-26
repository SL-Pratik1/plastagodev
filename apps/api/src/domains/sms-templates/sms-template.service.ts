import {
  SMS_TEMPLATE_KEYS,
  type Role,
  type SmsPreview,
  type SmsTemplate,
  type SmsTemplateKey,
  type SmsTemplateWrite,
} from '@plastago/shared';
import { smsTagsOf, smsTemplateDefinition } from '../../integrations/sms-templates/catalogue.js';
import { smsLength } from '../../integrations/sms-templates/gsm.js';
import { setSmsTemplateOverrides } from '../../integrations/sms-templates/overrides.js';
import {
  canSwitchOffSms,
  setSmsSwitchedOff,
} from '../../integrations/sms-templates/send-settings.js';
import {
  defaultSmsTextOf,
  renderSms,
  sampleSmsValues,
  smsTagSample,
  smsTemplateIssues,
} from '../../integrations/sms-templates/render.js';
import { getSmsSender } from '../../integrations/messaging.js';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { authRepository } from '../auth/auth.repository.js';
import { smsTemplateRepository, type StoredSmsTemplate } from './sms-template.repository.js';

const log = logger.child({ module: 'sms-templates' });

/**
 * SMS templates (Matt, 5 Nov: "edit/customize outgoing SMS Templates too").
 *
 * ── Who may do what ─────────────────────────────────────────────────────────
 * A Super Admin, as with the email templates — the wording reaches every
 * customer and driver, and a sign-in text worded wrongly locks people out. The
 * route says so and this says it again (§6A double gate).
 *
 * ── How an edit reaches a text ─────────────────────────────────────────────
 * The builders read edits from memory (`integrations/sms-templates/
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

/** Marks a test, so it is never mistaken for a real notice. */
const TEST_PREFIX = 'TEST: ';

export const smsTemplateService = {
  async list(caller: Caller): Promise<SmsTemplate[]> {
    assertSuperAdmin(caller);
    const stored = byKey(await smsTemplateRepository.list());
    const off = new Set(await smsTemplateRepository.listSwitchedOff());
    return SMS_TEMPLATE_KEYS.map((key) => toTemplate(key, stored.get(key), off));
  },

  async save(key: SmsTemplateKey, input: SmsTemplateWrite, caller: Caller): Promise<SmsTemplate> {
    assertSuperAdmin(caller);
    assertValid(key, input.body);
    await smsTemplateRepository.save(key, input.body, caller.name);
    log.info({ key, by: caller.name }, 'SMS template saved');
    return this.reloadAndRead(key);
  },

  async reset(key: SmsTemplateKey, caller: Caller): Promise<SmsTemplate> {
    assertSuperAdmin(caller);
    await smsTemplateRepository.remove(key);
    log.info({ key, by: caller.name }, 'SMS template reset to its default');
    return this.reloadAndRead(key);
  },

  /** The edit as it would be sent, with sample details — saved or not. */
  preview(key: SmsTemplateKey, input: SmsTemplateWrite, caller: Caller): SmsPreview {
    assertSuperAdmin(caller);
    assertValid(key, input.body);
    return renderSample(key, input.body);
  },

  /** The edit, with sample details, to the Super Admin's own mobile. */
  async sendTest(
    key: SmsTemplateKey,
    input: SmsTemplateWrite,
    caller: Caller,
  ): Promise<{ sentTo: string }> {
    assertSuperAdmin(caller);
    assertValid(key, input.body);

    const user = await authRepository.findUserById(caller.userId);
    if (!user?.mobile) {
      throw AppError.validation(
        'Your user has no mobile number to send a test to — add one under Users',
      );
    }

    const { body } = renderSample(key, input.body);
    try {
      await getSmsSender().send({ to: user.mobile, body: `${TEST_PREFIX}${body}` });
    } catch (error) {
      log.warn({ key, err: error }, 'test SMS failed');
      throw AppError.dependencyUnavailable('The test SMS could not be sent — try again in a minute');
    }

    log.info({ key }, 'test SMS sent');
    return { sentTo: user.mobile };
  },

  /**
   * The On/Off switch (Matt, 16 Nov: "turn notifications on and off using a
   * toggle switch"). Off means nothing is sent — the sending service records
   * each one as skipped. The sign-in texts cannot be switched off: a driver or
   * a site supervisor could not get in.
   */
  async setEnabled(key: SmsTemplateKey, enabled: boolean, caller: Caller): Promise<SmsTemplate> {
    assertSuperAdmin(caller);
    if (!enabled && !canSwitchOffSms(key)) {
      throw AppError.validation('This text lets people sign in, so it is always sent', [
        { path: 'enabled', message: 'This text cannot be switched off' },
      ]);
    }
    await smsTemplateRepository.saveEnabled(key, enabled, {
      userId: caller.userId,
      name: caller.name,
    });
    log.info({ key, enabled, by: caller.name }, enabled ? 'SMS switched on' : 'SMS switched off');
    return this.reloadAndRead(key);
  },

  /** Loads every edit — and every switch — into memory, where the SMS builders read them. */
  async loadOverrides(): Promise<void> {
    setSmsSwitchedOff(new Set(await smsTemplateRepository.listSwitchedOff()));
    const stored = await smsTemplateRepository.list();
    setSmsTemplateOverrides(
      new Map<SmsTemplateKey, string>(stored.map((row) => [row.key, row.body])),
    );
  },

  /**
   * At boot: load now, then once a minute. Never fatal — a text sent with its
   * built-in wording is better than an API that will not start.
   */
  startRefreshing(): void {
    const refresh = () => {
      this.loadOverrides().catch((error: unknown) => {
        log.warn({ err: error }, 'could not load the SMS templates — built-in wording in use');
      });
    };
    refresh();
    setInterval(refresh, REFRESH_MS).unref();
  },

  async reloadAndRead(key: SmsTemplateKey): Promise<SmsTemplate> {
    await this.loadOverrides();
    const stored = byKey(await smsTemplateRepository.list());
    const off = new Set(await smsTemplateRepository.listSwitchedOff());
    return toTemplate(key, stored.get(key), off);
  },
};

/* ── Pieces ─────────────────────────────────────────────────────────────── */

function assertSuperAdmin(caller: Caller): void {
  if (!caller.roles.includes('super-admin')) {
    throw AppError.forbidden('Only a super admin can change the SMS templates');
  }
}

function assertValid(key: SmsTemplateKey, body: string): void {
  const issues = smsTemplateIssues(key, body);
  if (issues.length > 0) {
    throw AppError.validation(issues[0]?.message ?? 'Check the text message', issues);
  }
}

function renderSample(key: SmsTemplateKey, text: string): SmsPreview {
  const body = renderSms(key, sampleSmsValues(key), text);
  return { body, ...smsLength(body) };
}

function byKey(rows: StoredSmsTemplate[]): Map<SmsTemplateKey, StoredSmsTemplate> {
  return new Map(rows.map((row) => [row.key, row]));
}

function toTemplate(
  key: SmsTemplateKey,
  stored: StoredSmsTemplate | undefined,
  switchedOff: ReadonlySet<SmsTemplateKey>,
): SmsTemplate {
  const definition = smsTemplateDefinition(key);
  const defaults = defaultSmsTextOf(key);
  return {
    key,
    group: definition.group,
    label: definition.label,
    sentWhen: definition.sentWhen,
    tags: smsTagsOf(definition).map((tag) => ({
      name: tag.name,
      label: tag.label,
      sample: smsTagSample(tag),
      optional: tag.optional ?? false,
    })),
    required: [...definition.required],
    autoShortens: definition.autoShortens ?? false,
    current: stored?.body ?? defaults,
    defaults,
    edited: stored !== undefined,
    updatedAt: stored ? stored.updatedAt.toISOString() : null,
    updatedBy: stored?.updatedBy ?? null,
    enabled: !(canSwitchOffSms(key) && switchedOff.has(key)),
    enabledLocked: !canSwitchOffSms(key),
  };
}
