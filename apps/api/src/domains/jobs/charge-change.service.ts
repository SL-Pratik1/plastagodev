import type { JobChargeChangeResult, JobChargeRemove, JobStatus, Money } from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { moneyToCents } from '../../lib/money.js';
import { brandRepository } from '../brands/brand.repository.js';
import { UNSENT_STATUSES, invoiceRepository } from '../invoices/invoice.repository.js';
import { settingsRepository } from '../settings/settings.repository.js';
import {
  CHARGE_CHANGE_LABELS,
  chargeChangeRule,
  type ChargeChangeRule,
  type ChargeInvoiceForRule,
} from './charge-changes.js';
import {
  jobRepository,
  type ChargeForChange,
  type ChargeInvoice,
  type JobScope,
} from './job.repository.js';

const log = logger.child({ module: 'jobs' });

/**
 * A charge change on the job card (Matt, 27 Nov), against the database: the
 * facts `chargeChangeRule` decides on, and taking a charge off.
 *
 * ── Two doors, one rule ───────────────────────────────────────────────────
 * Matthew, 1 Dec, on the invoice page: *"I can't delete charges… Probably just
 * needs a little bin icon next to it."* The job card could take a driver's
 * approved charge off an unsent invoice; the invoice page could not, because
 * it had a rule of its own. Now both read the rule HERE, the same way, and the
 * invoice page's bin takes a charge off exactly as the job card does — so the
 * two pages never disagree about what may come off, or what it does.
 *
 * ── Why this is its own file ──────────────────────────────────────────────
 * `job.service` imports `invoiceService` (a change rebuilds the invoice), so
 * the invoices domain cannot import `job.service` back without a cycle. Both
 * import this instead. It reads and writes through repositories only; the one
 * thing it needs of the invoices domain — rebuilding an invoice — is handed in
 * by whichever door the change came through (`ChargeBilling`).
 */

/** A charge's figures, before or after a change. */
export type ChargeFigures = { quantity: number; unitRate: Money; amount: Money };

/** An invoice a charge is on: the stored facts, and what the rule needs of them. */
export interface ChargeInvoiceView {
  raw: ChargeInvoice;
  rule: ChargeInvoiceForRule;
}

/** One charge, the invoice it is on, and what the office may do to it. */
export interface ChargeUnderRule {
  charge: ChargeForChange;
  invoice: ChargeInvoiceView | null;
  rule: ChargeChangeRule;
}

/** The job, a charge on it, its invoice and the rule — what a change starts from. */
export interface ChargeUnderChange extends ChargeUnderRule {
  job: NonNullable<Awaited<ReturnType<typeof jobRepository.findSummary>>>;
}

/** Who made the change — as both doors' callers carry it. */
export interface ChargeChanger {
  userId: string;
  name: string;
}

/**
 * Brings a job's unsent invoices up to date with its charges:
 * `invoiceService.billApprovedCharges`, passed in by the caller rather than
 * imported — see "Why this is its own file" above.
 */
export type ChargeBilling = (jobIds: readonly string[]) => Promise<{
  invoices: ReadonlyArray<{ invoiceNumber: number }>;
  notInvoiced: ReadonlyArray<{ jobNumber: number; reason: string }>;
}>;

const UNSCOPED: JobScope = { accountId: null, bookedByUserId: null, driverId: null };

/** A sent invoice's date, as the office reads it. */
const SENT_ON = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Australia/Sydney',
});

/* ── What the office may do to a charge ──────────────────────────────────── */

/**
 * The charges of a job, each with its invoice and the rule's answer — keyed by
 * charge id. The job read says from this what the job card offers, and the
 * invoice read which lines get a bin (1 Dec): one reading, so one answer.
 */
export async function chargesUnderRule(
  job: { id: string; status: JobStatus },
  chargeIds: readonly string[],
): Promise<Map<string, ChargeUnderRule>> {
  if (chargeIds.length === 0) return new Map();

  const [stored, invoices, percentages, typed] = await Promise.all([
    jobRepository.chargesOfJob(job.id),
    invoicesForCharges(chargeIds),
    percentageCodes(),
    typedJobInvoice(job.id),
  ]);

  const wanted = new Set(chargeIds);
  return new Map(
    stored
      .filter((charge) => wanted.has(charge.id))
      .map((charge): [string, ChargeUnderRule] => {
        const invoice = invoices.get(charge.id) ?? null;
        return [
          charge.id,
          {
            charge,
            invoice,
            rule: chargeChangeRule(charge, {
              jobStatus: job.status,
              percentage: percentages.has(charge.code),
              invoice: invoice?.rule ?? null,
              typedJobInvoice: typed,
            }),
          },
        ];
      }),
  );
}

/** The job, the charge, its invoice and the rule — or the 404 that fits. */
export async function chargeUnderChange(
  jobId: string,
  chargeId: string,
): Promise<ChargeUnderChange> {
  const job = await jobRepository.findSummary(jobId, UNSCOPED);
  if (!job) throw AppError.notFound('No such job');
  const charge = await jobRepository.findChargeOnJob(jobId, chargeId);
  if (!charge) throw AppError.notFound('That charge is no longer on this job — reload it');

  const [invoices, percentages, typed] = await Promise.all([
    invoicesForCharges([charge.id]),
    percentageCodes(),
    typedJobInvoice(jobId),
  ]);
  const invoice = invoices.get(charge.id) ?? null;
  return {
    job,
    charge,
    invoice,
    rule: chargeChangeRule(charge, {
      jobStatus: job.status,
      percentage: percentages.has(charge.code),
      invoice: invoice?.rule ?? null,
      typedJobInvoice: typed,
    }),
  };
}

/** The codes that are a percentage on the price list. */
export async function percentageCodes(): Promise<Set<string>> {
  const index = await settingsRepository.additionalServiceIndex();
  return new Set(
    [...index].filter(([, service]) => service.kind === 'percentage').map(([code]) => code),
  );
}

/**
 * The invoice each charge is on, named as the customer's PDF names it
 * ("PGE-104103"), and whether it has gone out — sent, or already in Xero.
 */
export async function invoicesForCharges(
  chargeIds: readonly string[],
): Promise<Map<string, ChargeInvoiceView>> {
  const invoices = await jobRepository.invoicesForCharges(chargeIds);
  if (invoices.size === 0) return new Map();
  const views = await invoiceViews([...invoices.values()]);
  return new Map(
    [...invoices].flatMap(([chargeId, invoice]): Array<[string, ChargeInvoiceView]> => {
      const view = views.get(invoice.invoiceId);
      return view ? [[chargeId, view]] : [];
    }),
  );
}

/** A job's invoice typed in by hand, if it has one — see `typedInvoicesForJob`. */
async function typedJobInvoice(jobId: string): Promise<ChargeInvoiceForRule | null> {
  const [first] = await jobRepository.typedInvoicesForJob(jobId);
  if (!first) return null;
  return (await invoiceViews([first])).get(first.invoiceId)?.rule ?? null;
}

/** Invoices as the rule reads them, by id — labelled as the customer's PDF labels them. */
async function invoiceViews(
  invoices: readonly ChargeInvoice[],
): Promise<Map<string, ChargeInvoiceView>> {
  const letterheads = await brandRepository
    .findLetterheads(invoices.map((invoice) => invoice.brandId))
    .catch((error: unknown) => {
      // A missing prefix is a plainer label, not a failed page.
      log.warn({ err: error }, 'could not read brand prefixes for charge invoices');
      return new Map<string, { invoicePrefix: string }>();
    });

  return new Map(
    invoices.map((invoice): [string, ChargeInvoiceView] => {
      const prefix = letterheads.get(invoice.brandId)?.invoicePrefix.trim() ?? '';
      return [
        invoice.invoiceId,
        {
          raw: invoice,
          rule: {
            // As the console's `formatInvoiceNumber` prints it.
            label:
              prefix === ''
                ? `#${String(invoice.invoiceNumber)}`
                : `${prefix}-${String(invoice.invoiceNumber)}`,
            sent: !UNSENT_STATUSES.includes(invoice.status) || invoice.inXero,
            sentOn: invoice.sentAt ? SENT_ON.format(invoice.sentAt) : null,
            inXero: invoice.inXero,
            lineCount: invoice.lineCount,
            typedLineCount: invoice.typedLineCount,
          },
        },
      ];
    }),
  );
}

/* ── Taking a charge off ─────────────────────────────────────────────────── */

/**
 * Takes a charge off its job — from the job card (Matt, 27 Nov: "If I need to
 * delete the charge, I can't delete it") or from its line on the invoice page
 * (Matthew, 1 Dec). The rule's refusal is the 409; the last line on an unsent
 * invoice stays — a draft for nothing is not an invoice.
 *
 * ── An unsent invoice changes with it ─────────────────────────────────────
 * The charge goes first, then the invoice is rebuilt from the job — and if the
 * invoice cannot follow, the charge is put back exactly as it was (same id,
 * same approval record). Never the job saying one figure and the invoice
 * another. The reason goes on the invoice's trail and the job's timeline.
 *
 * The door checks WHO may; this does the rest, the same for both.
 */
export async function removeJobCharge(
  under: ChargeUnderChange,
  input: JobChargeRemove,
  caller: ChargeChanger,
  bill: ChargeBilling,
  from: 'job card' | 'invoice page',
): Promise<JobChargeChangeResult> {
  const { job, charge, invoice, rule } = under;
  if (!rule.remove) {
    throw AppError.conflict(rule.note ?? 'This charge can’t be removed here');
  }
  assertAsSeen(charge, input.was);

  const removed = await jobRepository.deleteChargeIf(job.id, charge.id, {
    quantity: charge.quantity,
    amount: charge.amount,
    approvalState: charge.approvalState,
  });
  if (!removed) throw await movedMeanwhile(job.id, charge.id);

  const before = figuresOf(charge);
  if (invoice) {
    try {
      await rebillChargeInvoice(job, invoice, bill);
    } catch (error) {
      // Exactly as it was — same id, same approval record — and the invoice with it.
      await jobRepository.restoreCharge(removed);
      await bill([job.id]);
      throw error;
    }
    await recordOnInvoice(invoice, job.id, caller, {
      action: 'line-removed',
      description: charge.description,
      before,
      after: null,
      reason: input.reason,
    });
  }

  await noteOnTimeline(job.id, caller, {
    label: CHARGE_CHANGE_LABELS.removed,
    detail:
      `${charge.description} (${figuresText(before)}) taken off.` +
      (invoice ? ` Invoice ${invoice.rule.label} updated to match.` : '') +
      ` Why: ${input.reason}`,
  });
  log.info(
    {
      jobId: job.id,
      chargeId: charge.id,
      code: charge.code,
      before,
      invoice: invoice?.rule.label,
      by: caller.name,
    },
    `charge removed on the ${from}`,
  );

  return {
    jobNumber: job.jobNumber,
    description: charge.description,
    before,
    after: null,
    invoiceLabel: invoice?.rule.label ?? null,
  };
}

/**
 * Brings the unsent invoice a changed charge is on up to date — the billing an
 * approval runs. Throws when that invoice was not rebuilt (sent in the
 * meantime, or billing refused), so the caller puts the charge back.
 */
export async function rebillChargeInvoice(
  job: { id: string; jobNumber: number },
  invoice: ChargeInvoiceView,
  bill: ChargeBilling,
): Promise<void> {
  const billing = await bill([job.id]);
  const rebuilt = billing.invoices.some(
    (raised) => raised.invoiceNumber === invoice.raw.invoiceNumber,
  );
  if (rebuilt) return;

  const state = await jobRepository.invoiceState(invoice.raw.invoiceId);
  if (state && (!UNSENT_STATUSES.includes(state.status) || state.inXero)) {
    throw AppError.conflict(
      `Invoice ${invoice.rule.label} was sent while you were changing it, so nothing was changed. Reload the job.`,
    );
  }
  const reason = billing.notInvoiced.find((entry) => entry.jobNumber === job.jobNumber)?.reason;
  throw AppError.conflict(
    `Invoice ${invoice.rule.label} could not be brought up to date, so nothing was changed${
      reason ? ` — ${reason}` : ''
    }. Reload the job and try again.`,
  );
}

/* ── Guards ──────────────────────────────────────────────────────────────── */

/**
 * The charge must still read as the person saw it. Somebody else's change in
 * the meantime is not written over — they are told what it is now.
 */
export function assertAsSeen(
  charge: ChargeForChange,
  was: { quantity: number; amount: Money },
): void {
  if (
    charge.quantity === was.quantity &&
    moneyToCents(charge.amount) === moneyToCents(was.amount)
  ) {
    return;
  }
  throw AppError.conflict(
    `Somebody changed this charge a moment ago — it is now ${figuresText(charge)}. Reload the job and check it before changing it.`,
  );
}

/** Why a guarded write matched nothing: gone, decided, or changed underneath. */
export async function movedMeanwhile(jobId: string, chargeId: string): Promise<AppError> {
  const now = await jobRepository.findChargeOnJob(jobId, chargeId);
  if (!now) return AppError.notFound('That charge has already been removed — reload the job');
  return AppError.conflict(
    `Somebody changed this charge a moment ago — it is now ${figuresText(now)}${
      now.approvalState === 'approved' || now.approvalState === 'rejected'
        ? `, ${now.approvalState}`
        : ''
    }. Reload the job and check it before changing it.`,
  );
}

/* ── The trail ───────────────────────────────────────────────────────────── */

/** The change on the invoice's own trail — its "Changes" list. Never undoes the change. */
export async function recordOnInvoice(
  invoice: ChargeInvoiceView,
  jobId: string,
  caller: ChargeChanger,
  change: {
    action: 'line-changed' | 'line-removed' | 'charge-added';
    description: string;
    before: ChargeFigures | null;
    after: ChargeFigures | null;
    reason: string;
  },
): Promise<void> {
  await invoiceRepository
    .recordChange({
      invoiceId: invoice.raw.invoiceId,
      jobId,
      ...change,
      byId: caller.userId,
      by: caller.name,
    })
    .catch((error: unknown) => {
      log.error(
        { err: error, invoiceId: invoice.raw.invoiceId, jobId },
        'charge changed, but the invoice trail could not be written',
      );
    });
}

/** The change on the job's timeline: who, what, and why. Never undoes the change. */
export async function noteOnTimeline(
  jobId: string,
  caller: ChargeChanger,
  entry: { label: string; detail: string },
): Promise<void> {
  await jobRepository
    .appendEvent({
      jobId,
      label: entry.label,
      actor: caller.name,
      status: null,
      detail: entry.detail,
    })
    .catch((error: unknown) => {
      log.error(
        { err: error, jobId },
        'charge changed, but the timeline entry could not be written',
      );
    });
}

/* ── Saying it ───────────────────────────────────────────────────────────── */

/** "$1,234.50" — an amount as the office reads it. */
export function dollars(value: Money): string {
  return `$${Number(value).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "2 × $30.00 = $60.00" — a rate keeps its four places when it has them. */
export function figuresText(figures: ChargeFigures): string {
  const rate = Number(figures.unitRate);
  const shownRate = Number.isInteger(Math.round(rate * 10_000) / 100)
    ? dollars(figures.unitRate)
    : `$${String(rate)}`;
  return `${figures.quantity.toLocaleString('en-AU')} × ${shownRate} = ${dollars(figures.amount)}`;
}

export function figuresOf(charge: ChargeForChange): ChargeFigures {
  return { quantity: charge.quantity, unitRate: charge.unitRate, amount: charge.amount };
}
