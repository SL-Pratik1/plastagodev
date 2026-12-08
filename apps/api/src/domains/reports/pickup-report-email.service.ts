import type {
  Account,
  PickupReportEmail,
  PickupReportEmailWrite,
  PickupReportSend,
  Role,
} from '@plastago/shared';
import {
  buildPickupVolumesWorkbook,
  workbookFileName,
  type WorkbookPictures,
} from '@plastago/shared/pickup-volumes-workbook';
import { PDFDocument } from 'pdf-lib';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { isSwitchedOff } from '../../integrations/email-templates/send-settings.js';
import { getMailer } from '../../integrations/messaging.js';
import { buildMonthlyPickupReportEmail, monthName } from '../../integrations/notice-messages.js';
import { getStorage } from '../../integrations/storage.js';
import { accountRepository } from '../accounts/account.repository.js';
import { brandRepository } from '../brands/brand.repository.js';
import { weightShownTo } from '../driver/weight-readings.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import { pickupReportRepository, type FinishedStatus } from './pickup-report-email.repository.js';
import { buildPickupVolumeReport, type Caller } from './report.service.js';

const log = logger.child({ module: 'pickup-report-email' });

/**
 * The monthly pickup report, emailed (Matt, 16 Nov): "Need a way to setup
 * monthly pickup volumes reports to be automatically emailed to customers on
 * the 1st of the month for the previous month."
 *
 * ── What goes ─────────────────────────────────────────────────────────────
 * Last month's Pickup Volumes spreadsheet for that one customer — the same
 * builder as "Download Excel" on Reports — narrowed to the freight items the
 * office chose, attached to a short email from noreply@.
 *
 * ── To whom ───────────────────────────────────────────────────────────────
 * The addresses typed on the customer page, or, when none are, the customer's
 * Accounts contact (25 Nov — the only contact the office can set; nothing in
 * the app creates a sustainability contact). One email per address, as the
 * certificate does: a forwarded report should not carry everybody's address.
 *
 * New customers start with it ON (see `accountRepository.create`). One with
 * nobody to send to may stay on: the card warns, and the month is skipped.
 *
 * ── When ──────────────────────────────────────────────────────────────────
 * The scheduler runs it on the 1st from 7 am Sydney time, and again on each
 * of the next six days for whatever did not go — a server asleep on the 1st,
 * a mail server that was down. A customer is sent each month once: the
 * automatic send is unique per customer per month (see the model).
 *
 * Nothing is sent for a month with no pickups — no empty reports.
 */

const OFFICE_ROLES = new Set<Role>(['super-admin', 'operations', 'office-staff']);

/** How many past sends the customer page lists. */
const SENDS_SHOWN = 5;

/** The scheduler's window: the 1st, plus six days to catch up. */
export const MONTHLY_SEND_LAST_DAY = 7;

export interface MonthlyRunOutcome {
  month: string;
  sent: number;
  skipped: number;
  failed: number;
}

interface DeliveryOutcome {
  status: FinishedStatus;
  recipients: string[];
  pickups: number;
  note: string | null;
}

export const pickupReportEmailService = {
  /** The customer page's card. */
  async get(accountId: string, caller: Caller): Promise<PickupReportEmail> {
    assertOffice(caller);
    const account = await loadAccount(accountId);
    return view(account);
  },

  async save(
    accountId: string,
    input: PickupReportEmailWrite,
    caller: Caller,
  ): Promise<PickupReportEmail> {
    assertOffice(caller);
    const account = await loadAccount(accountId);

    const emails = [...new Set(input.emails.map((email) => email.trim().toLowerCase()))];
    const freightItemIds = [...new Set(input.freightItemIds)];
    const known = new Set((await freightItemRepository.list()).map((item) => item.id));
    if (freightItemIds.some((id) => !known.has(id))) {
      throw AppError.validation('One of those freight items no longer exists', [
        { path: 'freightItemIds', message: 'Choose the freight items again' },
      ]);
    }
    // On with nobody to send to is allowed (25 Nov): new customers start on,
    // and the card shows a warning until an address or Accounts email exists.

    await pickupReportRepository.saveSetting(
      account.id,
      { enabled: input.enabled, emails, freightItemIds },
      { id: caller.userId, name: caller.name },
    );
    log.info(
      { accountId: account.id, enabled: input.enabled, by: caller.name },
      'monthly pickup report setting saved',
    );
    return view(account);
  },

  /**
   * "Send last month's now" — for the office to check it, or to send one
   * again. Works whether or not the monthly send is turned on, and is never
   * limited; it is recorded beside the automatic ones.
   */
  async sendNow(accountId: string, caller: Caller): Promise<PickupReportSend> {
    assertOffice(caller);
    const account = await loadAccount(accountId);
    const setting = await pickupReportRepository.findSetting(account.id);
    const recipients = recipientsFor(setting?.emails ?? [], account);
    if (recipients.length === 0) {
      throw AppError.validation(`${account.name} has nobody to send it to`, [
        { path: 'emails', message: NOBODY_MESSAGE },
      ]);
    }
    if (isSwitchedOff('monthly-pickup-report')) {
      throw AppError.conflict(
        'The "Monthly pickup report" email is switched off in Settings → Emails, so nothing can be sent.',
      );
    }

    const month = previousMonth(todayInSydney());
    const sendId = await pickupReportRepository.startOfficeSend(account.id, month, {
      id: caller.userId,
      name: caller.name,
    });
    const outcome = await deliver(account, month, setting?.freightItemIds ?? [], recipients);
    await pickupReportRepository.finishSend(sendId, outcome);
    log.info(
      { accountId: account.id, month, status: outcome.status, by: caller.name },
      'monthly pickup report sent from the customer page',
    );
    return {
      month,
      trigger: 'office',
      status: outcome.status,
      recipients: outcome.recipients,
      pickups: outcome.pickups,
      by: caller.name,
      note: outcome.note,
      at: new Date().toISOString(),
    };
  },

  /**
   * The scheduler's run: last month's report to every customer that has it
   * turned on and has not had it yet. Never throws for one customer — the
   * rest still go.
   */
  async runMonthly(today: string = todayInSydney()): Promise<MonthlyRunOutcome> {
    const month = previousMonth(today);
    const outcome: MonthlyRunOutcome = { month, sent: 0, skipped: 0, failed: 0 };
    const settings = await pickupReportRepository.enabledSettings();

    for (const setting of settings) {
      const sendId = await pickupReportRepository.claimScheduled(setting.accountId, month);
      if (!sendId) continue; // Done already, or another server has it.

      let result: DeliveryOutcome;
      try {
        const account = await accountRepository.findById(setting.accountId, { accountId: null });
        if (!account || account.status !== 'active') {
          result = {
            status: 'skipped',
            recipients: [],
            pickups: 0,
            note: 'The customer is not active',
          };
        } else {
          const recipients = recipientsFor(setting.emails, account);
          result =
            recipients.length === 0
              ? {
                  status: 'skipped',
                  recipients: [],
                  pickups: 0,
                  note: 'Nobody to send it to — no address typed and nobody ticked Invoices',
                }
              : await deliver(account, month, setting.freightItemIds, recipients);
        }
      } catch (error) {
        log.error(
          { err: error, accountId: setting.accountId, month },
          'monthly pickup report failed',
        );
        result = { status: 'failed', recipients: [], pickups: 0, note: 'It could not be prepared' };
      }

      await pickupReportRepository.finishSend(sendId, result);
      if (result.status === 'sent') outcome.sent += 1;
      else if (result.status === 'failed') outcome.failed += 1;
      else outcome.skipped += 1;
    }

    log.info(outcome, 'monthly pickup reports run');
    return outcome;
  },
};

/* ── Building and sending one ────────────────────────────────────────────── */

/**
 * Builds a customer's report for a month and emails it, one email per address.
 *
 * ⚠️ Never throws for a mail failure: what reached whom is the outcome. A send
 * that reached nobody is `failed`, which the next day's run tries again; one
 * that reached somebody is `sent`, and is not repeated to them.
 */
async function deliver(
  account: Account,
  month: string,
  freightItemIds: readonly string[],
  recipients: readonly string[],
): Promise<DeliveryOutcome> {
  const { from, to } = monthRange(month);
  const report = await buildPickupVolumeReport(
    {
      from,
      to,
      accountIds: [account.id],
      freightItemIds: [...freightItemIds],
      suburb: null,
      zoneId: null,
      driverId: null,
    },
    /*
     * The customer's kg only (7 Dec): every job's for one shown m² and kg,
     * else per-kg jobs' alone — in the email, the file and every total in it.
     */
    weightShownTo(account.captureMode),
  );

  if (report.totalJobs === 0) {
    return {
      status: 'skipped',
      recipients: [],
      pickups: 0,
      note: `No pickups in ${monthName(month)} — nothing to send`,
    };
  }

  const items = await itemNames(freightItemIds);
  const pictures: WorkbookPictures = {
    dailyChart: null,
    zoneChart: null,
    logo: await logoFor(account.brandId),
  };
  const bytes = await buildPickupVolumesWorkbook(report, [account.name], pictures, items);
  const file = { filename: workbookFileName(report), content: Buffer.from(bytes) };
  const context = {
    accountName: account.name,
    month,
    pickups: report.totalJobs,
    weightKg: report.totalWeightKg,
    weightPerKgOnly: weightShownTo(account.captureMode) === 'per-kg',
    areaM2: report.totalAreaM2,
    items,
  };

  const reached: string[] = [];
  const missed: string[] = [];
  for (const address of recipients) {
    const email = buildMonthlyPickupReportEmail(address, context, file);
    // Switched off under Settings → Emails (16 Nov): nothing goes to anybody.
    if (email.switchedOff) {
      return {
        status: 'switched-off',
        recipients: [],
        pickups: report.totalJobs,
        note: 'The email is switched off in Settings → Emails',
      };
    }
    try {
      await getMailer().send(email);
      reached.push(address);
    } catch (error) {
      log.error({ err: error, accountId: account.id, month }, 'monthly pickup report email failed');
      missed.push(address);
    }
  }

  if (reached.length === 0) {
    return {
      status: 'failed',
      recipients: [],
      pickups: report.totalJobs,
      note: 'The email could not be sent',
    };
  }
  return {
    status: 'sent',
    recipients: reached,
    pickups: report.totalJobs,
    note: missed.length > 0 ? `Could not reach ${missed.join(', ')}` : null,
  };
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

function assertOffice(caller: Caller): void {
  if (!caller.roles.some((role) => OFFICE_ROLES.has(role))) {
    throw AppError.forbidden('The monthly pickup report is set up by the office');
  }
}

async function loadAccount(accountId: string): Promise<Account> {
  const account = await accountRepository.findById(accountId, { accountId: null });
  if (!account) throw AppError.notFound('No such customer');
  return account;
}

async function view(account: Account): Promise<PickupReportEmail> {
  const [setting, sends] = await Promise.all([
    pickupReportRepository.findSetting(account.id),
    pickupReportRepository.recentSends(account.id, SENDS_SHOWN),
  ]);
  const emails = setting?.emails ?? [];
  return {
    accountId: account.id,
    enabled: setting?.enabled ?? false,
    emails,
    freightItemIds: setting?.freightItemIds ?? [],
    contactEmails: accountsContactEmails(account),
    recipients: recipientsFor(emails, account),
    switchedOff: isSwitchedOff('monthly-pickup-report'),
    sends,
  };
}

const NOBODY_MESSAGE =
  'Add an email address here, or tick Invoices on a contact with an email (Contacts tab)';

/** The typed addresses, or the Accounts contact's when there are none. */
function recipientsFor(emails: readonly string[], account: Pick<Account, 'contacts'>): string[] {
  return emails.length > 0 ? [...emails] : accountsContactEmails(account);
}

function accountsContactEmails(account: Pick<Account, 'contacts'>): string[] {
  const found = account.contacts
    // The contacts ticked "Invoices" (8 Dec) — before the ticks, the accounts contact.
    .filter((contact) => contact.receivesInvoices && contact.email)
    .map((contact) => (contact.email ?? '').toLowerCase());
  return [...new Set(found)];
}

async function itemNames(freightItemIds: readonly string[]): Promise<string[]> {
  if (freightItemIds.length === 0) return [];
  const wanted = new Set(freightItemIds);
  return (await freightItemRepository.list())
    .filter((item) => wanted.has(item.id))
    .map((item) => item.name);
}

/** `2026-12-01` → `2026-11`. The month before the Sydney day given. */
export function previousMonth(today: string): string {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return month === 1
    ? `${String(year - 1)}-12`
    : `${String(year)}-${String(month - 1).padStart(2, '0')}`;
}

/** `2026-02` → 1 to 28 February 2026, as Sydney days. */
export function monthRange(month: string): { from: string; to: string } {
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5, 7));
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/**
 * The brand's logo for the top of the sheet, as the web download has it. Null
 * — and the sheet simply has none — when there is no logo, it is not a PNG or
 * JPEG, or it cannot be read.
 */
async function logoFor(brandId: string): Promise<WorkbookPictures['logo']> {
  try {
    const letterhead = await brandRepository.findLetterhead(brandId);
    if (!letterhead || letterhead.logoKey.trim() === '') return null;
    const bytes = await readAll(letterhead.logoKey);
    const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!png && !jpeg) return null;

    const document = await PDFDocument.create();
    const image = png ? await document.embedPng(bytes) : await document.embedJpg(bytes);
    return {
      dataUrl: `data:image/${png ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}`,
      width: image.width,
      height: image.height,
      extension: png ? 'png' : 'jpeg',
    };
  } catch (error) {
    log.warn({ err: error, brandId }, 'logo for the monthly pickup report could not be read');
    return null;
  }
}

async function readAll(key: string): Promise<Buffer> {
  const stream = await getStorage().get(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}
