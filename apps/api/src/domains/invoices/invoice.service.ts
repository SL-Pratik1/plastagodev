import {
  BILLED_WEIGHT_SOURCE_LABELS,
  unmetPhotoRules,
  type Invoice,
  type InvoiceChangeAction,
  type InvoiceChargeAdd,
  type InvoiceLineChange,
  type InvoiceLineRemove,
} from '@plastago/shared';
import type {
  InvoiceCounts,
  InvoiceDownload,
  InvoiceDownloads,
  InvoiceKind,
  InvoiceListItem,
  InvoiceResendResult,
  InvoiceStatus,
  PageMeta,
  RaisedInvoice,
  Role,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { formatMoney } from '../../integrations/invoice-pdf.js';
import { getStorage } from '../../integrations/storage.js';
import { logger } from '../../lib/logger.js';
import { applyRate, centsToMoney, moneyToCents } from '../../lib/money.js';
import { withTransaction } from '../../lib/transaction.js';
import { buildInvoiceEmail } from '../../integrations/notice-messages.js';
import { accountRepository } from '../accounts/account.repository.js';
import { brandRepository } from '../brands/brand.repository.js';
import { notificationRepository } from '../notifications/notification.repository.js';
import { notificationService } from '../notifications/notification.service.js';
import { outboundService } from '../notifications/outbound.service.js';
import {
  billableCharges,
  completionEvidence,
  jobRepository,
  setBilledWeight,
  setInvoiceStatus,
  weightFactsFor,
} from '../jobs/job.repository.js';
// The job card's charge rule and removal (1 Dec) — never `job.service`, which imports this file.
import {
  chargeUnderChange,
  chargesUnderRule,
  removeJobCharge,
  type ChargeBilling,
} from '../jobs/charge-change.service.js';
import { REQUIRED_PHOTOS } from '../jobs/photo-protocol.js';
import { pricingService } from '../settings/pricing.service.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { invoiceRenderService } from './invoice-render.service.js';
import { xeroService } from '../xero/xero.service.js';
import {
  UNSENT_STATUSES,
  invoiceRepository,
  type CreateInvoiceInput,
  type InvoiceScope,
  type JobInvoiceRow,
  type ListInvoicesQuery,
} from './invoice.repository.js';

const log = logger.child({ module: 'invoices' });

/**
 * Invoicing (M7).
 *
 * ── The split is the whole point of this domain ───────────────────────────
 * Matt, 33:56, on why their current system loses them money:
 *
 *   *"the system we have doesn't really allow us to split onto two invoices"*
 *
 * Additional charges need their OWN purchase order, and that PO can take three
 * months to arrive. Today everything must go on one invoice, so the cash for a
 * pickup that has already happened waits on a PO for a $90 contamination
 * charge. Here the base invoice goes out immediately against the PO that was
 * already on the job, and the extras become a second invoice that waits on its
 * own without holding the first one up.
 *
 * ⚠️ Every figure is INTEGER CENTS internally and a decimal string on the wire
 * (§6A.10 #1). These have to match TransVirtual to the cent (Risk 1).
 */

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
  accountId: string | null;
}

const CUSTOMER_ROLES = new Set<Role>(['customer-administrator', 'customer-site-supervisor']);

/** Roles that may send, approve and record POs. */
const FINANCE_ROLES = new Set<Role>(['super-admin', 'operations', 'office-staff']);

/**
 * An id that matches nothing, for a customer whose session carries no account.
 * Fail CLOSED — "which account is this" with no answer means none of them.
 */
const MATCHES_NOTHING = '000000000000000000000000';

/** GST is 10% in Australia and is not a setting anybody may change. */
const GST_DIVISOR = 10;

/** The send-log event every invoice email is recorded under. */
const INVOICE_EMAIL_EVENT = 'invoice-sent';

/** How long after a resend the same invoice cannot be resent — see `claimResend`. */
const RESEND_GAP_MS = 60_000;

/**
 * Why invoices on these brands cannot go out yet, or null when they can.
 *
 * A tax invoice must name the supplier and show their ABN. With a brand's
 * company name or ABN left empty, the PDF's FROM box printed blank and still
 * went to the customer. Checked per BRAND (2 Nov): PlastaGo being complete says
 * nothing about EasyLift.
 */
async function businessDetailsProblem(brandIds: readonly string[]): Promise<string | null> {
  const letterheads = await brandRepository.findLetterheads(brandIds);

  for (const id of new Set(brandIds)) {
    const brand = letterheads.get(id);
    if (!brand) return 'The brand on this invoice no longer exists — check Settings → Brands.';

    const missing = [
      brand.companyName.trim() === '' ? 'company name' : null,
      brand.abn.trim() === '' ? 'ABN' : null,
    ].filter((item): item is string => item !== null);

    if (missing.length > 0) {
      return `Add the ${missing.join(' and ')} for ${brand.name} under Settings → Brands first — a tax invoice must show them.`;
    }
  }
  return null;
}

/**
 * A brand's default payment days — what an invoice falls back to when its
 * customer has none of its own. Seven, the schema default, if the brand is
 * somehow gone: a due date is required and a guess here is visible and fixable.
 */
async function brandTermsDays(brandId: string): Promise<number> {
  return (await brandRepository.findLetterhead(brandId))?.paymentTermsDays ?? 7;
}

async function assertBusinessDetails(brandIds: readonly string[]): Promise<void> {
  const problem = await businessDetailsProblem(brandIds);
  if (problem !== null) throw AppError.conflict(problem);
}

/**
 * Who sends an invoice on completion (21 Oct).
 *
 * Not a real user, and deliberately visible as such — the same convention as
 * the certificates' automatic path. Nobody in the office made this decision.
 */
const AUTOMATIC_CALLER: Caller = {
  userId: 'system',
  name: 'PlastaGo',
  roles: ['super-admin'],
  accountId: null,
};

/** What invoicing a completed job did. See `invoiceCompletedJob`. */
export interface AutoInvoiceOutcome {
  /** What was missing, in words, when the job was held back instead. */
  held: string[];
  /** Invoice numbers raised or brought up to date. */
  invoiced: number[];
  /** Invoice numbers that went out. */
  sent: number[];
  /**
   * Invoice numbers raised and left waiting for the office to approve and
   * send — the Super Admin's "Hold invoices for approval" (27 Nov).
   */
  waiting: number[];
}

/**
 * Every "waiting for approval" bell about one job starts with this (27 Nov).
 * The rest of the key is the ids of the invoices it is about, so a NEW set of
 * waiting invoices on the same job — an extras invoice a week later — is a new
 * bell, while billing the same set again only refreshes the wording.
 */
function approvalBellPrefix(jobId: string): string {
  return `invoice-approval:${jobId}:`;
}

export const invoiceService = {
  async list(
    query: ListInvoicesQuery,
    caller: Caller,
  ): Promise<{ data: InvoiceListItem[]; meta: PageMeta }> {
    return invoiceRepository.list(query, scopeFor(caller));
  },

  /**
   * How many invoices wait for the office to approve and send, and how many
   * wait on a purchase order (27 Nov) — the Invoices page's tab badges.
   */
  async counts(caller: Caller): Promise<InvoiceCounts> {
    assertFinance(caller);
    return invoiceRepository.counts();
  },

  async get(id: string, caller: Caller): Promise<Invoice> {
    const invoice = await invoiceRepository.findById(id, scopeFor(caller));

    // 404, not 403 — a 403 confirms the invoice exists, and an invoice carries
    // what somebody pays.
    if (!invoice) throw AppError.notFound('No such invoice');

    // The office's question ("did it reach them?"), not the customer's — and
    // nothing a customer can change, nor the office's reasons (16 Nov).
    if (isCustomer(caller)) {
      return {
        ...invoice,
        editable: false,
        // How it went into OUR books is the office's business (25 Nov).
        xeroSentAs: null,
        xeroSentAsReason: null,
        changes: [],
        weightBilling: null,
        lines: invoice.lines.map((line) => ({ ...line, removable: false })),
      };
    }

    const [emails, changes, weightBilling, lines] = await Promise.all([
      notificationRepository.sendsForInvoice(invoice.id, INVOICE_EMAIL_EVENT),
      invoiceRepository.changesFor(invoice.id),
      weightBillingOn(invoice),
      withRemovableLines(invoice),
    ]);
    return {
      ...invoice,
      lines,
      changes,
      weightBilling,
      emails: emails.map((email) => ({
        to: email.toMasked,
        at: email.sentAt.toISOString(),
        outcome: email.outcome,
        detail: email.detail,
      })),
    };
  },

  /**
   * Change one line's quantity and price on an UNSENT invoice (Matt, 16 Nov:
   * "I need to be able to manually edit invoice pricing or add charges to an
   * invoice").
   *
   * ── Why the change is made to the JOB's charge ────────────────────────────
   * An unsent invoice is rebuilt from its job's charges whenever more of them
   * are billed — so a figure typed onto the line alone would be undone by the
   * next approval. The charge is re-priced and the invoice rebuilt from it:
   * the job page, the reports, the Xero codes and the invoice all say one
   * thing. A line with no job behind it (an imported invoice) is changed on
   * the invoice alone.
   *
   * Sent invoices are refused: they are with the customer and in Xero.
   */
  async changeLine(
    invoiceId: string,
    lineId: string,
    input: InvoiceLineChange,
    caller: Caller,
  ): Promise<Invoice> {
    assertFinance(caller);
    const invoice = await editableInvoice(invoiceId, caller);
    const line = await invoiceRepository.findLine(invoiceId, lineId);
    if (!line) throw AppError.notFound('That line is not on this invoice — reload and try again');

    const before = { quantity: line.quantity, unitRate: line.unitRate, amount: line.amount };
    const after = {
      quantity: input.quantity,
      unitRate: input.unitRate,
      amount: centsToMoney(applyRate(input.unitRate, input.quantity)),
    };
    if (before.quantity === after.quantity && Number(before.unitRate) === Number(after.unitRate)) {
      throw AppError.validation('Nothing has changed', [
        { path: 'unitRate', message: 'Change the price or the quantity, or cancel' },
      ]);
    }

    if (line.sourceChargeId && invoice.jobId) {
      await assertBuiltFromCharges(invoice);
      const previous = await jobRepository.repriceCharge(line.sourceChargeId, after);
      if (!previous) {
        throw AppError.conflict(
          'The charge behind that line no longer exists — reload and try again',
        );
      }
      try {
        await rebillInvoice(invoice, caller);
      } catch (error) {
        // Never leave the job saying one thing and the invoice another.
        await jobRepository.repriceCharge(line.sourceChargeId, previous);
        throw error;
      }
      // A per-kg job's kg line (27 Nov): the office's kg now — see `lockOfficeKg`.
      if (after.quantity !== before.quantity) {
        await lockOfficeKg(invoice.jobId, line.sourceChargeId, after.quantity);
      }
    } else if (!(await invoiceRepository.repriceLooseLine(invoiceId, lineId, after))) {
      throw sentWhileChanging();
    }

    await recordChange(invoice, caller, {
      action: 'line-changed',
      description: line.description,
      before,
      after,
      reason: input.reason,
    });
    log.info({ invoiceId, lineId, before, after, by: caller.name }, 'invoice line changed');
    return this.get(invoiceId, caller);
  },

  /**
   * Add a charge from the price list to an UNSENT invoice (Matt, 16 Nov).
   *
   * It becomes a charge on the job — so it shows there, reaches the reports
   * and carries its Xero codes — marked as added on this kind of invoice, so
   * billing keeps it here (even on a futile job, which otherwise bills only
   * its fee). The price is this customer's own unless one is typed.
   *
   * Charges that need approval are not added here: they go to Approvals, as
   * when anybody else raises one. Contamination and a futile pickup come from
   * the driver's report.
   */
  async addCharge(invoiceId: string, input: InvoiceChargeAdd, caller: Caller): Promise<Invoice> {
    assertFinance(caller);
    const invoice = await editableInvoice(invoiceId, caller);
    if (!invoice.jobId) {
      throw AppError.validation('This invoice has no job behind it, so a charge cannot be added', [
        { path: 'code', message: 'Add the charge on the job instead' },
      ]);
    }
    await assertBuiltFromCharges(invoice);

    /*
     * Any type on the Settings list — the office's own included (27 Nov) —
     * switched on, and one the office adds by hand. Contamination and a futile
     * pickup come from the driver's report; extra bags from the bag count.
     */
    const service = await settingsRepository.findAdditionalService(input.code);
    if (service && !service.active) {
      throw AppError.conflict(
        `${service.label} is switched off, so it can't be added. Switch it on in Settings → Pricing → Additional charges.`,
      );
    }
    if (
      !service ||
      !service.addable ||
      service.systemGenerated ||
      DRIVER_REPORTED.has(input.code)
    ) {
      throw AppError.validation('That charge cannot be added to an invoice', [
        { path: 'code', message: 'Choose a charge from the list' },
      ]);
    }
    if (service.requiresApproval) {
      throw AppError.validation(`${service.label} needs approval first`, [
        {
          path: 'code',
          message: 'Add it on the job — it is billed once it is approved',
        },
      ]);
    }

    // A percentage is a share of the invoice: one of it, whatever was typed.
    const quantity = service.kind === 'percentage' ? 1 : input.quantity;
    let unitRate: string;
    let amount: string;
    if (input.unitRate !== null) {
      unitRate = input.unitRate;
      amount = centsToMoney(applyRate(unitRate, quantity));
    } else {
      const priced = await pricingService.priceAdditionalService(input.code, {
        quantity,
        baseAmount: invoice.subtotalExGst,
        jobId: invoice.jobId,
      });
      amount = priced.amountExGst;
      unitRate = centsToMoney(Math.round(moneyToCents(amount) / quantity));
    }

    const chargeId = await jobRepository.addOfficeCharge({
      jobId: invoice.jobId,
      code: input.code,
      description: service.label,
      quantity,
      unitRate,
      amount,
      // The office is billing it, on purpose, to this invoice — nothing to approve.
      approvalState: 'not-required',
      raisedBy: caller.name,
      note: input.reason,
      addedOnInvoiceKind: invoice.kind,
    });
    try {
      await rebillInvoice(invoice, caller);
    } catch (error) {
      await jobRepository.deleteAddedOnInvoice(chargeId);
      throw error;
    }

    await recordChange(invoice, caller, {
      action: 'charge-added',
      description: service.label,
      before: null,
      after: { quantity, unitRate, amount },
      reason: input.reason,
    });
    log.info({ invoiceId, code: input.code, amount, by: caller.name }, 'charge added to invoice');
    return this.get(invoiceId, caller);
  },

  /**
   * Take a charge off an UNSENT invoice — and off its job. Matthew, 1 Dec:
   * *"I can't delete charges… Add, edit, delete charges manually if required
   * would be one of the things… Probably just needs a little bin icon next to
   * it."* Until then only a charge added here by hand (16 Nov) could come off.
   *
   * ── The job card's rule, and the job card's removal ───────────────────────
   * What may come off is `chargeChangeRule`'s answer, read exactly as the job
   * card reads it — so the bin shows on the same charges on both pages, and
   * this refuses what the job card would, in its words. A charge added here by
   * hand comes off as it always has; any other is taken off the job card's way
   * (`removeJobCharge`): guarded against a change made meanwhile, the invoice
   * rebuilt without it, the charge put back if that fails, and the reason on
   * the invoice's trail and the job's timeline.
   *
   * It is always the CHARGE that goes, never the line alone: a line dropped
   * with its charge still on the job looks unbilled, and is billed again.
   * A line typed in by hand has no charge behind it — its price is changed.
   */
  async removeLine(
    invoiceId: string,
    lineId: string,
    input: InvoiceLineRemove,
    caller: Caller,
  ): Promise<Invoice> {
    assertFinance(caller);
    const invoice = await editableInvoice(invoiceId, caller);
    const line = await invoiceRepository.findLine(invoiceId, lineId);
    if (!line) throw AppError.notFound('That line is not on this invoice — reload and try again');
    if (!line.sourceChargeId || !invoice.jobId) {
      throw AppError.conflict(
        'This line was typed in, not built from a charge on the job, so it can’t be taken off. Change its price instead.',
      );
    }

    const under = await chargeUnderChange(invoice.jobId, line.sourceChargeId);
    if (under.charge.addedOnInvoiceKind === null) {
      /*
       * The line as this invoice holds it is the job card's "as seen": a charge
       * that no longer matches its line (changed meanwhile) is refused, never
       * taken off unseen.
       */
      await removeJobCharge(
        under,
        { reason: input.reason, was: { quantity: line.quantity, amount: line.amount } },
        caller,
        billCharges,
        'invoice page',
      );
      return this.get(invoiceId, caller);
    }

    if (!under.rule.remove) {
      throw AppError.conflict(under.rule.note ?? 'This charge can’t be taken off here');
    }
    if (invoice.lines.length <= 1) {
      throw AppError.conflict('An invoice needs at least one line');
    }
    await assertBuiltFromCharges(invoice);

    const removed = await jobRepository.deleteAddedOnInvoice(line.sourceChargeId);
    if (!removed) throw AppError.conflict('That charge has already gone — reload the invoice');
    try {
      await rebillInvoice(invoice, caller);
    } catch (error) {
      // Put it back exactly as it was.
      await jobRepository.addOfficeCharge({
        jobId: invoice.jobId,
        code: removed.code,
        description: line.description,
        quantity: line.quantity,
        unitRate: line.unitRate,
        amount: line.amount,
        approvalState: 'not-required',
        raisedBy: removed.raisedBy ?? caller.name,
        note: removed.note,
        addedOnInvoiceKind: invoice.kind,
      });
      throw error;
    }

    const before = { quantity: line.quantity, unitRate: line.unitRate, amount: line.amount };
    await recordChange(invoice, caller, {
      action: 'line-removed',
      description: line.description,
      before,
      after: null,
      reason: input.reason,
    });
    log.info({ invoiceId, lineId, by: caller.name }, 'hand-added charge taken off an invoice');
    return this.get(invoiceId, caller);
  },

  /**
   * Matt, 21 Oct: *"the job invoice itself gets sent immediately. And we wait
   * for the POs and approve those once we receive those POs."*
   *
   * Runs when the driver completes a job: bills it, and sends whatever is ready
   * to go. An invoice that needs a PO the job does not have stays in Awaiting
   * PO, exactly as before; extra charges still wait for approval.
   *
   * ── …unless the office holds it (27 Nov) ──────────────────────────────────
   * Matthew, at the show-and-tell: *"approve every invoice for now would be the
   * go."* With the Super Admin's "Hold invoices for approval" — the default —
   * the invoice is raised and STOPS: not emailed, not in Xero. The office gets
   * one bell per job, checks it, and presses Approve & send, which is the same
   * delivery as below. "Send automatically" is the 21 Oct behaviour, unchanged.
   *
   * ── Why it checks the evidence first ──────────────────────────────────────
   * Nobody looks at the job before it is billed any more. The photos and what
   * the driver collected are what defend the charge, so a job missing them is
   * held back and the office is told, rather than billed blind.
   *
   * ⚠️ Never throws. The completion is already written, and a driver at a site
   * must not see a failure because billing could not finish — the office gets
   * a bell and Raise invoice finishes it.
   */
  async invoiceCompletedJob(jobId: string): Promise<AutoInvoiceOutcome> {
    const outcome: AutoInvoiceOutcome = { held: [], invoiced: [], sent: [], waiting: [] };
    let jobNumber: number | null = null;

    try {
      const job = await jobRepository.findById(jobId, {
        accountId: null,
        bookedByUserId: null,
        driverId: null,
      });
      if (!job || job.status !== 'completed') return outcome;
      jobNumber = job.jobNumber;

      const evidence = await completionEvidence(jobId);
      // Priced per m² with no m² — its purchase order had none (23 Oct).
      const missingArea = lacksArea(job);
      // Charged per kg with no kg (16 Nov) — held the same way.
      const missingKg = lacksWeight(job);
      outcome.held = [
        // The same rules the driver's Complete button reads, so a job the phone
        // let through as photographed is never held here as missing a shot —
        // e.g. Cars on site taken instead of Site closed (7 Dec).
        ...unmetPhotoRules(REQUIRED_PHOTOS, evidence.uploadedSlots).map(
          (rule) => `the ${rule.label.toLowerCase()} photo`,
        ),
        ...(evidence.weightsRecorded ? [] : ['what was collected']),
        ...(missingArea ? ['its m²'] : []),
        ...(missingKg ? ['its kg'] : []),
      ];

      if (outcome.held.length > 0) {
        await notificationService.notifyOffice({
          category: 'invoice',
          severity: 'action',
          title: `Job #${String(job.jobNumber)} was not invoiced automatically`,
          body:
            missingArea && outcome.held.length === 1
              ? 'It has no m², and this customer is charged per m². Set the m² on the job and it is invoiced straight away.'
              : missingKg && outcome.held.length === 1
                ? 'It has no kg, and it is charged per kg. Set the kg on the job and it is invoiced straight away.'
                : `It was completed without ${listOf(outcome.held)}. ${missingArea ? 'Set the m² on the job, then check' : missingKg ? 'Set the kg on the job, then check' : 'Check'} the job and use Raise invoice.`,
          href: `/admin/jobs/${jobId}`,
          subjectKey: `auto-invoice-held:${jobId}`,
          jobId,
          jobNumber: job.jobNumber,
        });
        log.warn({ jobId, jobNumber: job.jobNumber, missing: outcome.held }, 'auto invoice held');
        return outcome;
      }

      const billed = await billJob(job);
      outcome.invoiced = billed.invoices.map((invoice) => invoice.invoiceNumber);

      const ready = billed.invoices.filter((invoice) => invoice.status === 'draft');
      if (ready.length === 0) return outcome;

      // 27 Nov — raised, and waiting for the office. Nothing is emailed or pushed.
      if ((await settingsRepository.invoiceSendingMode()) === 'hold') {
        outcome.waiting = ready.map((invoice) => invoice.invoiceNumber);
        await notifyWaitingForApproval(job);
        log.info(
          { jobId, jobNumber: job.jobNumber, waiting: outcome.waiting },
          'job invoiced on completion — waiting for approval',
        );
        return outcome;
      }

      /*
       * 27 Nov — "Send automatically", but a per-kg job's kg is not final: a
       * hand load waits for its truck's weighbridge figure (`sendWeighedInvoice`
       * sends it then), and a kg far from the expected waits for the office.
       */
      const weightHold = weightHoldOf(job);
      if (weightHold !== null) {
        outcome.waiting = ready.map((invoice) => invoice.invoiceNumber);
        await notifyWeightHold(job, weightHold);
        log.info(
          { jobId, jobNumber: job.jobNumber, waiting: outcome.waiting, hold: weightHold },
          'job invoiced on completion — held over its kg',
        );
        return outcome;
      }

      await sendOnItsOwn(job, ready, outcome);
      log.info({ jobId, jobNumber: job.jobNumber, ...outcome }, 'job invoiced on completion');
    } catch (error) {
      log.error({ err: error, jobId }, 'automatic invoicing failed — Raise invoice will finish it');
      await notificationService.notifyOffice({
        category: 'invoice',
        severity: 'action',
        title: `Job ${jobNumber === null ? '' : `#${String(jobNumber)} `}could not be invoiced automatically`,
        body: 'Something went wrong while billing it. Open the job and use Raise invoice.',
        href: `/admin/jobs/${jobId}`,
        subjectKey: `auto-invoice-failed:${jobId}`,
        jobId,
        jobNumber,
      });
    }

    return outcome;
  },

  /**
   * A per-kg job's weighbridge figure is in (27 Nov): with "Send automatically",
   * its invoice that was waiting for it goes now — unless the kg is far from the
   * expected, which waits for the office (the tip-off's bell says so). Under
   * "Hold for approval" nothing moves: the office sends it.
   *
   * ⚠️ Never throws — it runs at the weighbridge, after the docket is written.
   */
  async sendWeighedInvoice(jobId: string): Promise<AutoInvoiceOutcome> {
    const outcome: AutoInvoiceOutcome = { held: [], invoiced: [], sent: [], waiting: [] };
    try {
      if ((await settingsRepository.invoiceSendingMode()) !== 'automatic') return outcome;
      const job = await jobRepository.findById(jobId, {
        accountId: null,
        bookedByUserId: null,
        driverId: null,
      });
      if (!job || job.status !== 'completed' || weightHoldOf(job) !== null) return outcome;

      // The base invoice carries the kg line. Extras never went out on their own.
      const ready = (await invoiceRepository.forJob(jobId)).filter(
        (invoice) => invoice.kind === 'base' && invoice.status === 'draft',
      );
      if (ready.length === 0) return outcome;

      await sendOnItsOwn(job, ready, outcome);
      log.info({ jobId, jobNumber: job.jobNumber, ...outcome }, 'per-kg invoice sent once weighed');
    } catch (error) {
      log.error({ err: error, jobId }, 'could not send a per-kg invoice once weighed');
    }
    return outcome;
  },

  /**
   * Emails a sent invoice again (21 Oct).
   *
   * Invoices go out on their own now, so this is how the office answers "they
   * never got it". Every address is tried again, even one that worked before:
   * the person clicking has decided the first attempt did not land.
   */
  async resend(id: string, caller: Caller): Promise<InvoiceResendResult> {
    assertFinance(caller);

    const invoice = await invoiceRepository.findById(id, scopeFor(caller));
    if (!invoice) throw AppError.notFound('No such invoice');

    if (UNSENT_STATUSES.includes(invoice.status)) {
      throw AppError.conflict(
        invoice.status === 'awaiting-po'
          ? 'That invoice is waiting for a purchase order — it has not been sent yet'
          : 'That invoice has not been sent yet — use Approve & send',
      );
    }

    await assertBusinessDetails([invoice.brandId]);

    // A double click (or two people at once) emailed the customer twice, a
    // millisecond apart. The first press wins; the next minute is refused.
    const claimed = await invoiceRepository.claimResend(
      id,
      scopeFor(caller),
      new Date(),
      RESEND_GAP_MS,
    );
    if (!claimed) {
      throw AppError.conflict(
        'That invoice was emailed a moment ago. Wait a minute before sending it again.',
      );
    }

    const email = await emailInvoice(invoice, { resend: true });

    if (email.noRecipient) {
      throw AppError.conflict(
        `${invoice.accountName} has nobody ticked for invoices — on the customer’s Contacts tab, tick Invoices on a contact with an email, then resend`,
      );
    }

    log.info(
      { invoiceId: id, sentTo: email.sentTo.length, failed: email.failed.length, by: caller.name },
      'invoice resent',
    );
    return { sentTo: email.sentTo, failed: email.failed };
  },

  /**
   * M7.1 — bill a finished job: raise its invoices, or bring the unsent ones up
   * to date with its charges.
   *
   * ── Why this is one call that may produce two invoices ────────────────────
   * Because the split is a property of the ACCOUNT's PO policy, not a choice at
   * the point of invoicing. An account with no PO requirement gets everything on
   * one document: the split exists to unblock cash, and where nothing is blocked
   * it would only be noise on a builder's desk.
   *
   * ── Why it can change an invoice as well as create one ────────────────────
   * It used to create and nothing else, and refused once the job had an
   * invoice of each kind. So a charge approved AFTER the invoice was raised was
   * never billed at all: a $120 futile fee approved eleven minutes too late sat
   * on its job, on no invoice, with no way to add it. Now such a charge joins
   * the job's invoice while that is still unsent, or rides on a second invoice
   * once the first has gone out. See `billJob`.
   *
   * Idempotent. A retried completion, or two office staff clicking at once, must
   * not bill the customer twice — `job_kind_unique` enforces that in the
   * database, and a charge already on an invoice is never placed again, so the
   * second caller gets an explanation rather than a duplicate.
   */
  async generateForJob(jobId: string, caller: Caller): Promise<RaisedInvoice[]> {
    assertFinance(caller);

    const job = await jobRepository.findById(jobId, {
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
    if (!job) throw AppError.notFound('No such job');

    /*
     * Only finished work is invoiced. A job still on a truck has no final
     * charges — the driver may yet report contamination — and invoicing it would
     * bill for a collection that has not happened.
     */
    if (!FINISHED_JOB_STATUSES.has(job.status)) {
      throw AppError.conflict(
        `Job ${String(job.jobNumber)} is ${job.status} — only completed or futile jobs can be invoiced`,
      );
    }

    const outcome = await billJob(job);
    if (outcome.invoices.length > 0) return outcome.invoices;

    /*
     * Nothing raised or changed is not success.
     *
     * This used to answer `201` with an empty array when every invoice already
     * existed, which reads to any caller as "done" — pressing it twice looked
     * like it worked twice and silently did nothing the second time. Say why
     * instead.
     */
    if (outcome.billable === 0) {
      throw AppError.conflict(
        job.status === 'futile'
          ? `Job ${String(job.jobNumber)} has nothing billable on it — the futile fee is still waiting for approval, or was waived`
          : `Job ${String(job.jobNumber)} has nothing billable on it — every charge is pending or rejected`,
      );
    }

    if (outcome.blocked.length > 0) throw AppError.conflict(outcome.blocked.join(' '));

    const raised = await invoiceRepository.forJob(jobId);
    throw AppError.conflict(
      `Job ${String(job.jobNumber)} has already been invoiced — nothing further to raise${
        raised.length > 0 ? ` (${raised.map((invoice) => invoice.kind).join(' and ')})` : ''
      }`,
    );
  },

  /**
   * M2.7 → M7.3 — bill the charges an approval has just made billable.
   *
   * ── Why approving bills ───────────────────────────────────────────────────
   * The approvals screen told the office an approved charge "moves to the
   * Awaiting PO queue". It did not: approving flipped a flag, the charge went on
   * no invoice, and it dropped out of every list anybody works from — money the
   * office believed was being chased, and was not.
   *
   * So a finished job is billed the moment one of its charges is approved: the
   * extras land on their own invoice (in Awaiting PO where the account needs a
   * PO), or join the job's unsent invoice. A job still under way is left alone
   * and billed with the job, and the caller is told so rather than promised a
   * queue entry that is not coming yet.
   *
   * ⚠️ Never throws. The approval is already committed by the time this runs,
   * and a billing failure must not turn a successful decision into an error the
   * office retries — that would be "none of those charges could be decided". A
   * failure is reported back per job, and Raise invoice on the job finishes it.
   */
  async billApprovedCharges(jobIds: readonly string[]): Promise<ApprovalBilling> {
    const result: ApprovalBilling = { invoices: [], awaitingJobCompletion: [], notInvoiced: [] };
    /*
     * 27 Nov — read once, and only when something is billed. An invoice raised
     * here was never sent on its own, in either mode; under Hold it also gets
     * the job's "waiting for approval" bell, like one raised on completion.
     */
    let holding: boolean | null = null;

    for (const jobId of jobIds) {
      const job = await jobRepository
        .findById(jobId, { accountId: null, bookedByUserId: null, driverId: null })
        .catch((error: unknown) => {
          log.error({ err: error, jobId }, 'could not read a job to bill its approved charges');
          return null;
        });
      if (!job) continue;

      if (!FINISHED_JOB_STATUSES.has(job.status)) {
        result.awaitingJobCompletion.push(job.jobNumber);
        continue;
      }

      try {
        const outcome = await billJob(job);

        result.invoices.push(
          ...outcome.invoices.map((invoice) => ({
            invoiceNumber: invoice.invoiceNumber,
            jobNumber: job.jobNumber,
            kind: invoice.kind,
            status: invoice.status,
            change: invoice.change,
          })),
        );

        if (outcome.blocked.length > 0) {
          result.notInvoiced.push({ jobNumber: job.jobNumber, reason: outcome.blocked.join(' ') });
        }

        if (outcome.invoices.some((invoice) => invoice.status === 'draft')) {
          holding ??= (await settingsRepository.invoiceSendingMode()) === 'hold';
          if (holding) await notifyWaitingForApproval(job);
        }
      } catch (error) {
        log.error(
          { err: error, jobId, jobNumber: job.jobNumber },
          'approved charges could not be billed — Raise invoice on the job will finish it',
        );
        result.notInvoiced.push({
          jobNumber: job.jobNumber,
          reason:
            error instanceof AppError
              ? error.message
              : 'Billing it failed — use Raise invoice on the job to try again.',
        });
      }
    }

    return result;
  },

  /**
   * M7.7 — draft → sent, in bulk.
   *
   * Returns how many actually changed rather than throwing on the ones that did
   * not: a bulk action on a grid selection is expected to be partly a no-op, and
   * failing the whole batch because one row moved would make the button useless.
   */
  async send(ids: readonly string[], caller: Caller): Promise<number> {
    assertFinance(caller);
    if (ids.length === 0) throw AppError.validation('Select at least one invoice');
    await assertBusinessDetails(await invoiceRepository.brandIdsOf(ids, scopeFor(caller)));

    const { changed } = await deliverInvoices(ids, caller);

    if (changed === 0) {
      const existing = await invoiceRepository.existingIds(ids, scopeFor(caller));

      throw AppError.conflict(
        existing.length === 0
          ? 'None of those invoices could be found'
          : 'None of the selected invoices could be sent — they may already be sent, or still waiting on a purchase order',
      );
    }

    log.info({ count: changed, by: caller.name }, 'invoices sent');
    return changed;
  },

  /**
   * M7.3 — release invoices whose PO has since been recorded.
   *
   * Only moves rows that ALREADY carry a PO. Approving without one would defeat
   * the account's PO policy, which is the thing standing between an invoice and
   * a builder's accounts department rejecting it.
   */
  async approve(ids: readonly string[], caller: Caller): Promise<number> {
    assertFinance(caller);
    if (ids.length === 0) throw AppError.validation('Select at least one invoice');

    const changed = await invoiceRepository.transitionMany({
      ids,
      fromStatuses: ['awaiting-po'],
      to: 'draft',
      scope: scopeFor(caller),
      requirePo: true,
    });

    // The jobs grid follows (30 Nov): Awaiting PO → Waiting for approval, as
    // it does when the PO is recorded on one invoice.
    if (changed > 0) {
      for (const jobId of await invoiceRepository.jobIdsOf(ids, scopeFor(caller))) {
        await refreshJobRollup(jobId);
      }
    }

    if (changed === 0) {
      throw AppError.conflict(
        'These invoices still need a purchase order before they can be released — record the PO on each one first',
      );
    }

    log.info({ count: changed, by: caller.name }, 'invoices approved off the awaiting-PO queue');
    return changed;
  },

  /**
   * M7.3 — record the PO that unblocks an invoice.
   *
   * Recording it also RELEASES the invoice: the queue is "approved charges
   * awaiting a PO", so the PO arriving is the exit condition. Storing the number
   * without moving the status would leave the row sitting there with a PO
   * printed beside it, which is how a queue stops being trusted.
   */
  /**
   * The account no longer needs a PO, so nothing of theirs should wait for one.
   *
   * Found by us: switching the policy off changes only what NEW invoices do.
   * Without this, every invoice already in Awaiting PO stays there for good —
   * its exit condition is a PO the customer will now never send.
   */
  async releaseAwaitingPoForAccount(accountId: string): Promise<number> {
    const { released, jobIds } = await invoiceRepository.releaseAwaitingPo(accountId);
    // The job grid's badge follows its invoices, as it does when a PO arrives.
    for (const jobId of jobIds) await refreshJobRollup(jobId);

    if (released > 0) log.info({ accountId, released }, 'awaiting-PO invoices released');
    return released;
  },

  async recordPo(id: string, poNumber: string, caller: Caller): Promise<void> {
    assertFinance(caller);

    const trimmed = poNumber.trim();
    if (!trimmed) {
      throw AppError.validation('A purchase order number is required', [
        { path: 'poNumber', message: 'Enter the purchase order number the customer issued' },
      ]);
    }

    const result = await invoiceRepository.recordPo(id, trimmed, scopeFor(caller));
    if (!result.matched) throw AppError.notFound('No such invoice');

    /*
     * The job's rollup follows, so the jobs grid agrees with the invoice list —
     * worked out from ALL the job's invoices. It used to be set to `invoiced`
     * outright, which cleared the badge while a second invoice on the same job
     * was still waiting on its own PO.
     */
    if (result.jobId) await refreshJobRollup(result.jobId);

    log.info({ invoiceId: id, poNumber: trimmed, by: caller.name }, 'purchase order recorded');
  },

  /**
   * M7.6 — render the invoice PDFs and hand back links to them.
   *
   * ── Why this returns URLs and no longer just a count ──────────────────────
   * ⚠️ It used to render into storage and answer `{ queued }`, which meant the
   * document existed and nobody could open it: the office pressed "PDF", saw a
   * toast, and the only rendering of an invoice anyone ever laid eyes on was the
   * copy attached to the customer's email. An invoice that has been sent to a
   * builder but never seen by the business that sent it is the defect this
   * closes.
   *
   * `downloads` may be SHORTER than `requested`: a brand with no template fails
   * that invoice alone, and the screen has to be able to say so rather than
   * report a success it did not have.
   */
  async requestPdf(ids: readonly string[], caller: Caller): Promise<InvoiceDownloads> {
    if (ids.length === 0) throw AppError.validation('Select at least one invoice');

    // Through the caller's own scope, so a customer cannot render somebody
    // else's invoice by pasting an id.
    const existing = await invoiceRepository.existingIds(ids, scopeFor(caller));
    if (existing.length === 0) throw AppError.notFound('None of those invoices could be found');

    /*
     * ⚠️ Rendered here rather than handed to a queue.
     *
     * `pdf-lib` draws in-process with no browser, so one invoice is a few
     * milliseconds — the connection-holding problem that justified a queue was
     * a property of spawning Chromium, and it went away with Chromium. A bulk
     * request is still bounded below so a fifty-invoice render cannot become a
     * request that never returns.
     */
    const context = await invoiceRenderService.context();
    const downloads: InvoiceDownload[] = [];

    for (const id of existing) {
      const invoice = await invoiceRepository.findById(id, scopeFor(caller));
      if (!invoice) continue;

      const download = await downloadFor(invoice, context);
      if (download) downloads.push(download);
    }

    log.info(
      { count: downloads.length, of: existing.length, by: caller.name },
      'invoice PDFs rendered',
    );
    return { requested: existing.length, downloads };
  },

  /**
   * I1 · M7.8 — re-push one invoice to Xero after a failure.
   *
   * ── Why this pushes inline rather than queueing ───────────────────────
   * It is a single invoice, triggered by somebody looking at the row and
   * waiting for an answer. Queueing it would mean the button reports success
   * whatever happens next and the user reloads until the badge changes —
   * which is exactly the "did that work?" experience this screen exists to
   * replace. The bulk path is different and does not come through here.
   *
   * Safe to press repeatedly: the push upserts on the stored `xeroInvoiceId`,
   * so a retry updates the invoice in Xero rather than raising a second one.
   */
  async retryXero(
    id: string,
    caller: Caller,
  ): Promise<{ pushed: boolean; message: string | null }> {
    assertFinance(caller);

    // Through the caller's own scope, so a retry cannot be aimed at an
    // invoice this person is not allowed to see.
    const invoice = await invoiceRepository.findById(id, scopeFor(caller));
    if (!invoice) throw AppError.notFound('No such invoice');

    if (invoice.status === 'draft' || invoice.status === 'awaiting-po') {
      throw AppError.conflict(
        'That invoice has not been sent yet, so there is nothing to push to Xero',
      );
    }

    const result = await xeroService.pushInvoice(id);

    log.info({ invoiceId: id, by: caller.name, pushed: result.pushed }, 'xero push retried');

    return result;
  },
};

/* ── Billing a job (M7.1, M7.3) ──────────────────────────────────────────── */

/** A job is billable once the work is over: collected, closed by the office, or futile. */
const FINISHED_JOB_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'admin-complete',
  'futile',
]);

/** The one charge a futile job is billed for. See `billJob`. */
const FUTILE_FEE_CODE = 'futile-pickup';

/** Both kinds, base first — the order a job's invoices are numbered in. */
const INVOICE_KIND_ORDER: readonly InvoiceKind[] = ['base', 'additional-charges'];

type BillableJob = NonNullable<Awaited<ReturnType<typeof jobRepository.findById>>>;
type BillableAccount = NonNullable<Awaited<ReturnType<typeof accountRepository.findById>>>;
type BillableCharge = Awaited<ReturnType<typeof billableCharges>>[number];

/** What billing an approval did, per job. See `billApprovedCharges`. */
export interface ApprovalBilling {
  invoices: Array<{
    invoiceNumber: number;
    jobNumber: number;
    kind: InvoiceKind;
    status: InvoiceStatus;
    change: 'created' | 'updated';
  }>;
  /** Jobs still under way — their charges are billed with the job. */
  awaitingJobCompletion: number[];
  notInvoiced: Array<{ jobNumber: number; reason: string }>;
}

interface BillingOutcome {
  /** Invoices created or changed, in numbering order. */
  invoices: RaisedInvoice[];
  /** Billable charges that could not be placed on any invoice, in words. */
  blocked: string[];
  /** How many charges on the job are billable at all. */
  billable: number;
}

/**
 * Brings a finished job's invoices into line with its billable charges.
 *
 *  • A charge on an invoice that has GONE OUT is settled and never placed again.
 *  • Every other billable charge goes on the invoice of its kind — the base
 *    invoice, or the additional-charges one that waits for its own PO — and an
 *    unsent invoice is rewritten to carry exactly its charges.
 *  • Once the base invoice has gone out, a new charge rides on the
 *    additional-charges invoice instead of being refused.
 *  • An unsent invoice left with nothing billable on it is removed.
 *
 * Running it twice changes nothing the second time, which is what makes it safe
 * to call from both the Raise invoice button and every approval.
 */
/**
 * A job priced per m² that has no m² — its purchase order carried none.
 *
 * ⚠️ Billing it used to send the invoice without its m² charge at all: the
 * customer was under-billed and nothing said so. A futile job is exempt; it
 * bills only the attendance fee.
 */
/**
 * Charged per kg with no kg (Matt, 16 Nov) — held, like a per-m² job with no m².
 * The kg is the one it is BILLED on (27 Nov): weighed, else booked.
 */
function lacksWeight(job: BillableJob): boolean {
  // A job read without its billing summary falls back to the booked kg.
  const kg = job.weightBilling ? job.weightBilling.kg : job.expectedWeightKg;
  return job.status !== 'futile' && job.weightPriced && (kg === null || kg <= 0);
}

/**
 * Why "Send automatically" must not send a per-kg job's invoice yet (27 Nov),
 * or null: a hand load waits for its truck's weighbridge figure, and a kg far
 * from the expected waits for the office to check it.
 */
function weightHoldOf(job: BillableJob): 'weighbridge' | 'check' | null {
  const billing = job.weightBilling;
  if (!billing) return null;
  if (billing.waitingForWeighbridge) return 'weighbridge';
  return billing.bigDifference ? 'check' : null;
}

/** The bell for an invoice "Send automatically" kept back over its kg. Never throws. */
async function notifyWeightHold(job: BillableJob, hold: 'weighbridge' | 'check'): Promise<void> {
  const billing = job.weightBilling;
  if (!billing) return;
  const kg = billing.kg === null ? 'no kg' : `${String(billing.kg)} kg`;
  try {
    await notificationService.notifyOffice({
      category: 'invoice',
      severity: 'action',
      title:
        hold === 'weighbridge'
          ? `Job #${String(job.jobNumber)} — invoice waiting for the weighbridge`
          : `Job #${String(job.jobNumber)} — check the kg before it is sent`,
      body:
        hold === 'weighbridge'
          ? `It is charged per kg and was hand loaded, so it is billed on its expected ${kg} for now. It goes on its own once the truck's weighbridge figure is in — or check it and press Approve & send.`
          : `It is billed on ${kg} (${BILLED_WEIGHT_SOURCE_LABELS[billing.source]}), far from the expected ${billing.expectedKg === null ? 'kg' : `${String(billing.expectedKg)} kg`}, so it was not sent. Check it, use Set kg if it is wrong, then press Approve & send.`,
      href: `/admin/jobs/${job.id}`,
      // Under the approval prefix, so sending the invoice clears it too.
      subjectKey: `${approvalBellPrefix(job.id)}kg-${hold}`,
      jobId: job.id,
      jobNumber: job.jobNumber,
    });
  } catch (error) {
    log.error({ err: error, jobId: job.id }, 'could not ring the kg hold bell');
  }
}

function lacksArea(job: BillableJob): boolean {
  return (
    job.status !== 'futile' &&
    job.areaPriced &&
    (job.expectedAreaM2 === null || job.expectedAreaM2 <= 0)
  );
}

async function billJob(job: BillableJob): Promise<BillingOutcome> {
  if (lacksArea(job)) {
    throw AppError.conflict(
      `Job #${String(job.jobNumber)} has no m², and this customer is charged per m². Set the m² on the job first.`,
    );
  }
  if (lacksWeight(job)) {
    throw AppError.conflict(
      `Job #${String(job.jobNumber)} has no kg, and it is charged per kg. Set the kg on the job first.`,
    );
  }

  const account = await accountRepository.findById(job.accountId, { accountId: null });
  if (!account) throw AppError.notFound('The account behind this job no longer exists');

  const [settings, existing, charges] = await Promise.all([
    settingsRepository.get(),
    invoiceRepository.forJob(job.id),
    billableCharges(job.id),
  ]);

  /*
   * ⚠️ A futile job bills the attendance fee and NOTHING else.
   *
   * Its service fee, area and bag charges were written at booking for a
   * pickup that never happened, and they used to go on the invoice beside the
   * fee — $930 billed for a truck turned away at the gate, with the rebooked
   * job then billing the full price again. A waived fee leaves nothing to bill.
   */
  /*
   * …and anything the office added by hand on the invoice itself (16 Nov):
   * that was a deliberate decision to bill it, futile or not.
   */
  const billable =
    job.status === 'futile'
      ? charges.filter(
          (charge) => charge.code === FUTILE_FEE_CODE || charge.addedOnInvoiceKind !== null,
        )
      : charges;

  const requiresPo = account.poPolicy === 'required-before-invoice';
  const split = requiresPo && settings.invoicing.splitAdditionalCharges;

  const current = new Map(existing.map((invoice) => [invoice.kind, invoice]));
  const hasGoneOut = (kind: InvoiceKind): boolean => {
    const invoice = current.get(kind);
    return invoice !== undefined && !UNSENT_STATUSES.includes(invoice.status);
  };

  const settled = new Set(
    existing
      .filter((invoice) => !UNSENT_STATUSES.includes(invoice.status))
      .flatMap((invoice) =>
        invoice.lines.flatMap((line) => (line.sourceChargeId ? [line.sourceChargeId] : [])),
      ),
  );

  const planned: Record<InvoiceKind, BillableCharge[]> = { base: [], 'additional-charges': [] };
  const blocked: string[] = [];

  for (const charge of billable) {
    if (settled.has(charge.id)) continue;

    /*
     * `system` and `office` charges are the job as sold: the service fee, the
     * area, the bags, anything the office added. `driver` charges are the
     * exceptions raised on site, and those are what need a second PO.
     */
    // A charge added by hand on an invoice stays on that kind of invoice (16 Nov).
    const preferred: InvoiceKind =
      charge.addedOnInvoiceKind ??
      (split && charge.source === 'driver' ? 'additional-charges' : 'base');
    // The base invoice is already with the customer: a later charge goes on a second one.
    const kind: InvoiceKind =
      preferred === 'base' && hasGoneOut('base') ? 'additional-charges' : preferred;

    if (hasGoneOut(kind)) {
      blocked.push(
        `${charge.description} could not be billed — job ${String(job.jobNumber)}'s additional-charges invoice has already been sent.`,
      );
      continue;
    }

    planned[kind].push(charge);
  }

  const issuedOn = today();
  // The JOB's brand (its freight item's, 6 Nov) supplies the default terms, like the letterhead.
  const termsDays = account.paymentTermsDays || (await brandTermsDays(job.brandId));
  const invoices: RaisedInvoice[] = [];
  let changed = false;

  for (const kind of INVOICE_KIND_ORDER) {
    const lines = planned[kind];
    const invoice = current.get(kind);

    // Gone out: never touched. Anything meant for it was routed away above.
    if (invoice && !UNSENT_STATUSES.includes(invoice.status)) continue;

    if (!invoice) {
      if (lines.length === 0) continue;

      /*
       * The status decides whether this can go out.
       *
       *  • No PO policy → `draft`, ready to send.
       *  • PO required and we have one → `draft`.
       *  • PO required and we do not → `awaiting-po`, which is the M7.3 queue.
       *    That is where money currently leaks, so it is a STATE rather than an
       *    absence somebody has to notice.
       *
       * ⚠️ On a PO-required account the additional-charges invoice starts with
       * NO PO even though the base invoice had one. That is the split: it needs
       * a NEW purchase order, and until one arrives it waits in Awaiting PO.
       */
      const poNumber = kind === 'base' || !requiresPo ? job.poNumber : null;
      const status: InvoiceStatus = !requiresPo || poNumber ? 'draft' : 'awaiting-po';

      const created = await createInvoice({
        job,
        account,
        kind,
        status,
        poNumber,
        lines,
        issuedOn,
        termsDays,
      });
      invoices.push({ ...created, change: 'created' });
      changed = true;
      continue;
    }

    if (sameLines(invoice.lines, lines)) continue;

    if (lines.length === 0) {
      /*
       * An invoice that never went out, now carrying nothing billable — the
       * full price raised on a futile job before the rule above existed. A
       * draft for money nobody owes is worse than no draft.
       */
      if (await invoiceRepository.deleteUnsent(invoice.id)) {
        log.warn(
          { jobId: job.id, jobNumber: job.jobNumber, invoiceNumber: invoice.invoiceNumber },
          'removed an unsent invoice that had nothing billable left on it',
        );
        changed = true;
      }
      continue;
    }

    const updated = await invoiceRepository.replaceLines(invoice.id, {
      ...totalsFor(lines),
      lines: lines.map(toInvoiceLine),
    });

    if (updated) {
      invoices.push({ ...updated, change: 'updated' });
      changed = true;
    } else {
      // Sent in the moment between the read and the write. Its charges stay put.
      blocked.push(
        `Invoice ${String(invoice.invoiceNumber)} was sent while job ${String(job.jobNumber)} was being billed — try again to bill what is left.`,
      );
    }
  }

  if (changed) {
    await refreshJobRollup(job.id, job.invoiceNumber);

    log.info(
      {
        jobId: job.id,
        jobNumber: job.jobNumber,
        invoices: invoices.map((invoice) => ({
          number: invoice.invoiceNumber,
          kind: invoice.kind,
          status: invoice.status,
          change: invoice.change,
        })),
      },
      'job billed',
    );
  }

  return { invoices, blocked, billable: billable.length };
}

/** Writes one new invoice, removing it again if the degraded path fails part-way. */
async function createInvoice(input: {
  job: BillableJob;
  account: BillableAccount;
  kind: InvoiceKind;
  status: InvoiceStatus;
  poNumber: string | null;
  lines: readonly BillableCharge[];
  issuedOn: string;
  termsDays: number;
}): Promise<InvoiceListItem> {
  const invoiceNumber = await settingsRepository.takeNextNumber('nextInvoiceNumber');
  let createdId: string | null = null;

  return withTransaction(
    async () =>
      invoiceRepository
        .create({
          invoiceNumber,
          kind: input.kind,
          status: input.status,
          accountId: input.account.id,
          accountName: input.account.name,
          /*
           * The JOB's brand — its freight item's (Matt, 6 Nov) — not the
           * customer's: a PlastaGo customer's brick pickup is a BrickGo invoice.
           * Logo, prefix, bank and wording all follow from this one id.
           */
          brandId: input.job.brandId,
          jobId: input.job.id,
          jobNumber: input.job.jobNumber,
          poNumber: input.poNumber,
          issuedOn: input.issuedOn,
          dueOn: addDays(input.issuedOn, input.termsDays),
          paymentTermsDays: input.termsDays,
          ...totalsFor(input.lines),
          templateName: 'Standard',
          notes: '',
          lines: input.lines.map(toInvoiceLine),
        })
        .then((row) => {
          createdId = row.id;
          return row;
        }),
    {
      label: 'create-invoice',
      compensate: async () => {
        if (createdId === null) return;
        log.warn({ invoiceNumber, invoiceId: createdId }, 'removing a half-created invoice');
        await invoiceRepository.deleteCascade(createdId);
      },
    },
  );
}

/**
 * The money on a set of lines.
 *
 * Rounded once, at the end. Rounding each line then summing produces a total
 * that disagrees with its own breakdown by a cent or two.
 */
function totalsFor(lines: readonly BillableCharge[]): {
  subtotalExGst: string;
  gst: string;
  totalIncGst: string;
} {
  const subtotalCents = lines.reduce((total, line) => total + moneyToCents(line.amount), 0);
  const gstCents = Math.round(subtotalCents / GST_DIVISOR);

  return {
    subtotalExGst: centsToMoney(subtotalCents),
    gst: centsToMoney(gstCents),
    totalIncGst: centsToMoney(subtotalCents + gstCents),
  };
}

function toInvoiceLine(charge: BillableCharge): CreateInvoiceInput['lines'][number] {
  return {
    description: charge.description,
    quantity: charge.quantity,
    unitRate: charge.unitRate,
    amount: charge.amount,
    raisedBy: charge.raisedBy,
    sourceChargeId: charge.id,
  };
}

/**
 * Whether an invoice already carries exactly these charges, as they now read.
 *
 * Compared on the figures as well as the ids, so a charge the office corrected
 * after the draft was raised brings the draft with it.
 */
function sameLines(existing: JobInvoiceRow['lines'], planned: readonly BillableCharge[]): boolean {
  if (existing.length !== planned.length) return false;

  const byCharge = new Map(existing.map((line) => [line.sourceChargeId, line]));
  return planned.every((charge) => {
    const line = byCharge.get(charge.id);
    return (
      line !== undefined &&
      line.description === charge.description &&
      line.quantity === charge.quantity &&
      line.unitRate === charge.unitRate &&
      line.amount === charge.amount
    );
  });
}

/**
 * The job's invoice badge, worked out from ALL its invoices.
 *
 * `awaiting-po` wins while any of them waits on a PO, then
 * `waiting-approval` while any is raised but sent to nobody (30 Nov) — the
 * grid shows the state that still needs the office, not the most optimistic. The number shown is the base
 * invoice's; `knownNumber` is what the job already records, so an unchanged
 * number is left alone rather than re-stamped with today's date.
 */
async function refreshJobRollup(jobId: string, knownNumber?: number | null): Promise<void> {
  const invoices = await invoiceRepository.forJob(jobId);

  const headline = invoices.find((invoice) => invoice.kind === 'base') ?? invoices[0];
  if (!headline) {
    await setInvoiceStatus(jobId, 'not-invoiced', null);
    return;
  }

  const status = invoices.some((invoice) => invoice.status === 'awaiting-po')
    ? 'awaiting-po'
    : invoices.some((invoice) => invoice.status === 'draft')
      ? 'waiting-approval'
      : invoices.every((invoice) => invoice.status === 'paid')
        ? 'paid'
        : 'invoiced';

  await setInvoiceStatus(
    jobId,
    status,
    knownNumber === undefined || headline.invoiceNumber === knownNumber
      ? undefined
      : headline.invoiceNumber,
  );
}

/* ── Sending (M7.7) ──────────────────────────────────────────────────────── */

/**
 * draft → sent, then the email and Xero. Shared by Send and by the automatic
 * path on completion, so the two cannot drift apart.
 *
 * Returns how many moved, and what the email did for each invoice that moved.
 */
async function deliverInvoices(
  ids: readonly string[],
  caller: Caller,
): Promise<{ changed: number; emails: Map<string, EmailOutcome> }> {
  const sentAt = new Date();
  const emails = new Map<string, EmailOutcome>();
  /** Jobs whose invoices went out in this batch — their approval bells may be done with. */
  const sentForJobs = new Set<string>();

  /*
   * ⚠️ `awaiting-po` is deliberately NOT in `fromStatuses`. An invoice still
   * waiting on a purchase order must not go out — that is the entire point of
   * the queue, and a builder's AP system rejects an invoice with no PO on it
   * anyway (Matt, 9:56).
   */
  const changed = await invoiceRepository.transitionMany({
    ids,
    fromStatuses: ['draft', 'unknown'],
    to: 'sent',
    scope: scopeFor(caller),
    /*
     * The stored PDF is cleared so the one that goes out is drawn NOW, as the
     * sent document. A copy drawn while it was a draft — the office pressing
     * PDF to check it — would otherwise become the document of record, missing
     * anything that changed since.
     */
    set: { sentAt, pdfKey: null, pdfRenderedAt: null },
  });
  if (changed === 0) return { changed, emails };

  /*
   * M7.7 — "sent" now means sent.
   *
   * ⚠️ AFTER the status transition, and per invoice rather than per batch.
   * The transition is the durable act (and the thing Xero and the ageing
   * report read); the emails are best-effort on top of it. One unreachable
   * accounts address must not roll back a batch of forty invoices, so each
   * send stands or fails alone and is recorded either way.
   *
   * ── Why it re-reads the invoice instead of trusting the selection ────────
   * `transitionMany` reports HOW MANY rows moved, not which — a bulk action
   * over a grid selection is expected to be partly a no-op. Emailing everything
   * that was selected would send a covering note for invoices that went out
   * last week. Matching `sentAt` to this batch identifies the ones that moved.
   */
  await Promise.all(
    ids.map(async (id) => {
      let invoice = await invoiceRepository.findById(id, scopeFor(caller));
      if (!invoice || invoice.status !== 'sent' || invoice.sentAt !== sentAt.toISOString()) return;
      if (invoice.jobId) sentForJobs.add(invoice.jobId);
      // An undated invoice (imported, or seeded) is dated as it goes out, so the
      // customer's copy never has blank ISSUED and DUE boxes.
      if (invoice.issuedOn === null) {
        const [account, brandDays] = await Promise.all([
          accountRepository.findById(invoice.accountId, { accountId: null }),
          brandTermsDays(invoice.brandId),
        ]);
        const issuedOn = today();
        const termsDays = account?.paymentTermsDays || brandDays;
        await invoiceRepository.ensureIssueDates(id, issuedOn, addDays(issuedOn, termsDays));
        invoice = (await invoiceRepository.findById(id, scopeFor(caller))) ?? invoice;
      }
      emails.set(id, await emailInvoice(invoice, { resend: false }));
    }),
  );

  /*
   * I1 · M7.8 — and into Xero.
   *
   * Same contract as the email above and for the same reason: after the
   * durable transition, per invoice, and never able to fail the batch. A
   * rejected invoice records "Xero push failed" on its own row with the
   * reason, which is where the office looks and what the Retry button acts
   * on. Rolling back forty sends because Xero disliked one account code
   * would be the wrong trade in both directions — the invoices really were
   * sent, and the customer already has the email.
   */
  await pushInvoicesToXero(ids, caller);

  // 27 Nov — a job with nothing left waiting has had its approval: the bell is done.
  await clearApprovalBells(sentForJobs);

  /*
   * The jobs grid follows (30 Nov): Waiting for approval → Invoiced. It never
   * had to while a raised invoice already read "Invoiced"; now that it reads
   * Waiting for approval, a send that left it there would say the customer
   * still has nothing.
   */
  for (const jobId of sentForJobs) await refreshJobRollup(jobId);

  return { changed, emails };
}

/**
 * "Send automatically" sending a job's ready invoices with nobody pressing a
 * button — at completion, or once a per-kg job's weighbridge figure is in.
 *
 * Raised, but not sent, while the PDF would print a blank FROM — a tax invoice
 * with no supplier or ABN; the office is told once, per job. An email that
 * reached nobody is the one other case the office must hear about.
 */
async function sendOnItsOwn(
  job: BillableJob,
  ready: ReadonlyArray<{ id: string; invoiceNumber: number }>,
  outcome: AutoInvoiceOutcome,
): Promise<void> {
  const missingDetails = await businessDetailsProblem([job.brandId]);
  if (missingDetails !== null) {
    await notificationService.notifyOffice({
      category: 'invoice',
      severity: 'action',
      title: `Job #${String(job.jobNumber)} was invoiced but not sent`,
      body: `${missingDetails} Then open the invoice and press Send invoice.`,
      href: '/admin/settings?tab=brands',
      subjectKey: `auto-invoice-no-business:${job.id}`,
      jobId: job.id,
      jobNumber: job.jobNumber,
    });
    log.warn(
      { jobId: job.id, jobNumber: job.jobNumber },
      'auto invoice not sent — business details missing',
    );
    return;
  }

  const { emails } = await deliverInvoices(
    ready.map((invoice) => invoice.id),
    AUTOMATIC_CALLER,
  );

  for (const invoice of ready) {
    const email = emails.get(invoice.id);
    if (email === undefined) continue;
    outcome.sent.push(invoice.invoiceNumber);

    if (email.sentTo.length === 0) {
      await notificationService.notifyOffice({
        category: 'invoice',
        severity: 'action',
        title: `Invoice ${email.invoiceNumber} was not emailed`,
        body: `${email.noRecipient ? `${email.accountName} has nobody ticked for invoices (customer’s Contacts tab)` : `The email failed: ${email.failed[0]?.reason ?? 'unknown error'}`}. Open it and press Resend invoice.`,
        href: `/admin/invoices/${invoice.id}`,
        subjectKey: `auto-invoice-email-failed:${invoice.id}`,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    }
  }
}

/**
 * The kg a per-kg job's invoice bills, for the office's invoice page (27 Nov).
 * On the base invoice only — the one its kg line is on. Never throws: an
 * invoice that cannot say where its kg came from still opens.
 */
async function weightBillingOn(invoice: Invoice): Promise<Invoice['weightBilling']> {
  if (!invoice.jobId || invoice.kind !== 'base') return null;
  try {
    const job = await jobRepository.findById(invoice.jobId, {
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
    const billing = job?.weightBilling ?? null;
    return billing ? { ...billing, editable: invoice.editable } : null;
  } catch (error) {
    log.warn({ err: error, invoiceId: invoice.id }, 'could not read the kg behind an invoice');
    return null;
  }
}

/**
 * The kg line of a per-kg job, changed on the invoice (27 Nov): that is the
 * office's kg now, and no later weighbridge figure replaces it. Best effort —
 * the line is already changed.
 */
async function lockOfficeKg(jobId: string, chargeId: string, kg: number): Promise<void> {
  try {
    const charge = await jobRepository.findChargeOnJob(jobId, chargeId);
    if (charge?.code !== 'weight-charge') return;
    const facts = await weightFactsFor(jobId);
    if (!facts?.weightPriced) return;
    await setBilledWeight(jobId, { kg, source: 'office' }, { unlessOffice: false });
  } catch (error) {
    log.error({ err: error, jobId }, 'could not mark the invoice kg as the office’s');
  }
}

/* ── Waiting for approval (27 Nov) ───────────────────────────────────────── */

/**
 * One bell for a job whose invoices are raised and waiting for the office to
 * approve and send — however many there are, so a job with a base and an
 * additional-charges invoice is one bell, not two.
 *
 * Says up front if the brand cannot issue a tax invoice yet (no ABN or company
 * name), so nobody finds out by pressing Approve & send.
 *
 * ⚠️ Never throws: the invoice is already raised, and a bell that could not be
 * rung must not turn that into "could not be invoiced".
 */
async function notifyWaitingForApproval(job: BillableJob): Promise<void> {
  try {
    const waiting = (await invoiceRepository.forJob(job.id))
      .filter((row) => row.status === 'draft')
      .sort((a, b) => a.invoiceNumber - b.invoiceNumber);
    if (waiting.length === 0) return;

    const invoices = (
      await Promise.all(
        waiting.map((row) => invoiceRepository.findById(row.id, { accountId: null })),
      )
    ).filter((invoice): invoice is Invoice => invoice !== null);
    const first = invoices[0];
    if (!first) return;

    const context = await invoiceRenderService.context();
    const numbers = await Promise.all(
      invoices.map((invoice) => invoiceRenderService.numberLabel(invoice, context)),
    );
    const totalIncGst = centsToMoney(
      invoices.reduce((sum, invoice) => sum + moneyToCents(invoice.totalIncGst), 0),
    );
    const subtotalExGst = centsToMoney(
      invoices.reduce((sum, invoice) => sum + moneyToCents(invoice.subtotalExGst), 0),
    );
    const missingDetails = await businessDetailsProblem(invoices.map((invoice) => invoice.brandId));

    const one = invoices.length === 1;
    await notificationService.notifyOffice({
      category: 'invoice',
      severity: 'action',
      title: one
        ? `Job #${String(job.jobNumber)} — invoice waiting for approval`
        : `Job #${String(job.jobNumber)} — ${String(invoices.length)} invoices waiting for approval`,
      body: [
        `${first.accountName}.`,
        one
          ? `Invoice ${numbers[0] ?? ''} (${formatMoney(totalIncGst)} inc GST) has not been emailed or sent to Xero.`
          : `Invoices ${listOf(numbers)} (${formatMoney(totalIncGst)} inc GST together) have not been emailed or sent to Xero.`,
        `Check ${one ? 'it' : 'them'}, change anything that needs it, then press Approve & send.`,
        ...(missingDetails === null ? [] : [missingDetails]),
      ].join(' '),
      href: one ? `/admin/invoices/${first.id}` : '/admin/invoices?view=approval',
      subjectKey: `${approvalBellPrefix(job.id)}${invoices.map((invoice) => invoice.id).join('+')}`,
      valueExGst: subtotalExGst,
      jobId: job.id,
      jobNumber: job.jobNumber,
    });
  } catch (error) {
    log.error({ err: error, jobId: job.id }, 'could not ring the waiting-for-approval bell');
  }
}

/**
 * Marks a job's "waiting for approval" bells read, for everybody, once none of
 * its invoices is waiting any more. Best effort — the invoices are sent.
 */
async function clearApprovalBells(jobIds: ReadonlySet<string>): Promise<void> {
  for (const jobId of jobIds) {
    try {
      const stillWaiting = (await invoiceRepository.forJob(jobId)).some(
        (invoice) => invoice.status === 'draft',
      );
      // Read, and reworded as done, so the centre stops asking (1 Dec live QA).
      if (!stillWaiting) {
        await notificationRepository.markSubjectsRead(approvalBellPrefix(jobId), {
          title: 'invoice sent',
          body: 'It has gone to the customer. Nothing on this job is waiting for approval any more.',
        });
      }
    } catch (error) {
      log.warn({ err: error, jobId }, 'could not clear the waiting-for-approval bell');
    }
  }
}

/* ── Changing an unsent invoice (Matt, 16 Nov) ───────────────────────────── */

/** Charges that come from the driver's report, with its photos — never added by hand. */
const DRIVER_REPORTED: ReadonlySet<string> = new Set(['contamination', 'futile-pickup']);

/** The invoice, if its lines may still change — unsent, so with neither the customer nor Xero. */
async function editableInvoice(id: string, caller: Caller): Promise<Invoice> {
  const invoice = await invoiceRepository.findById(id, scopeFor(caller));
  if (!invoice) throw AppError.notFound('No such invoice');
  if (!invoice.editable) {
    throw AppError.conflict(
      'This invoice has been sent — it is with the customer and in Xero, so its lines cannot be changed here',
    );
  }
  return invoice;
}

/**
 * Billing, as the job card's removal asks for it (`ChargeBilling`) — this
 * domain's own, handed over so the jobs domain never has to import it back.
 */
const billCharges: ChargeBilling = (jobIds) => invoiceService.billApprovedCharges(jobIds);

/**
 * The invoice's lines, each saying whether the office may take it off — the
 * bin (Matthew, 1 Dec). Exactly the charges the job card would let them remove:
 * the same rule, read the same way (`chargesUnderRule`), so the two pages never
 * disagree. Not a rate-card line (its m², kg or count changes it), not the
 * only line, not on a typed-in invoice, and never once it has been sent. A
 * line typed in by hand has no charge behind it, so no bin.
 *
 * Never throws: a rule that could not be read costs the bin, not the page the
 * office approves and sends from — and the removal reads the rule again itself.
 */
async function withRemovableLines(invoice: Invoice): Promise<Invoice['lines']> {
  const none = invoice.lines.map((line) => ({ ...line, removable: false }));
  if (!invoice.editable || !invoice.jobId) return none;

  try {
    const sources = await invoiceRepository.lineCharges(invoice.id);
    const chargeIds = [
      ...new Set([...sources.values()].flatMap((id) => (id === null ? [] : [id]))),
    ];
    if (chargeIds.length === 0) return none;

    const job = await jobRepository.findSummary(invoice.jobId, {
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
    if (!job) return none;

    const rules = await chargesUnderRule(job, chargeIds);
    return invoice.lines.map((line) => {
      const chargeId = sources.get(line.id) ?? null;
      return {
        ...line,
        removable: chargeId !== null && (rules.get(chargeId)?.rule.remove ?? false),
      };
    });
  } catch (error) {
    log.warn({ err: error, invoiceId: invoice.id }, 'could not tell which invoice lines may come off');
    return none;
  }
}

/**
 * Adding, removing or re-pricing a job charge rebuilds the invoice from the
 * job's charges — which would silently drop any line typed in by hand (an
 * imported or demo invoice). Refuse instead; its prices can still be changed.
 */
async function assertBuiltFromCharges(invoice: Invoice): Promise<void> {
  if (await invoiceRepository.hasLinesWithoutCharges(invoice.id)) {
    throw AppError.conflict(
      'Some lines on this invoice were typed in, not built from the job, so charges cannot be added or taken off here. Its lines’ prices can still be changed.',
    );
  }
}

function sentWhileChanging(): AppError {
  return AppError.conflict(
    'The invoice was sent while you were changing it, so nothing was changed. Reload it.',
  );
}

/**
 * Rebuilds an unsent invoice from its job's charges, after one of them
 * changed — the same billing that runs on approval. Throws, so the caller can
 * undo the charge, if the invoice went out in the meantime or could not be
 * brought up to date.
 */
async function rebillInvoice(invoice: Invoice, caller: Caller): Promise<void> {
  if (!invoice.jobId) return;
  const job = await jobRepository.findById(invoice.jobId, {
    accountId: null,
    bookedByUserId: null,
    driverId: null,
  });
  if (!job) throw AppError.notFound('The job behind this invoice no longer exists');

  const outcome = await billJob(job);
  const fresh = await invoiceRepository.findById(invoice.id, scopeFor(caller));
  if (!fresh || !UNSENT_STATUSES.includes(fresh.status)) throw sentWhileChanging();
  if (outcome.blocked.length > 0 && !outcome.invoices.some((raised) => raised.id === invoice.id)) {
    throw AppError.conflict(outcome.blocked.join(' '));
  }
}

/** "2 × $30.00 = $60.00" — a rate keeps its four places when it has them. */
function figuresText(figures: { quantity: number; unitRate: string; amount: string }): string {
  const rate = Number(figures.unitRate);
  const shownRate = Number.isInteger(Math.round(rate * 10_000) / 100)
    ? rate.toFixed(2)
    : String(rate);
  return `${figures.quantity.toLocaleString('en-AU')} × ${shownRate} = ${Number(figures.amount).toFixed(2)}`;
}

/**
 * Writes the change to the invoice's trail and to its job's timeline: who,
 * what, from what to what, and why.
 */
async function recordChange(
  invoice: Invoice,
  caller: Caller,
  change: {
    action: InvoiceChangeAction;
    description: string;
    before: { quantity: number; unitRate: string; amount: string } | null;
    after: { quantity: number; unitRate: string; amount: string } | null;
    reason: string;
  },
): Promise<void> {
  await invoiceRepository.recordChange({
    invoiceId: invoice.id,
    jobId: invoice.jobId,
    ...change,
    byId: caller.userId,
    by: caller.name,
  });

  if (!invoice.jobId) return;
  const what =
    change.action === 'line-changed' && change.before && change.after
      ? `${change.description}: ${figuresText(change.before)} → ${figuresText(change.after)}`
      : change.action === 'charge-added' && change.after
        ? `${change.description} added: ${figuresText(change.after)}`
        : `${change.description} taken off`;
  await jobRepository
    .appendEvent({
      jobId: invoice.jobId,
      label: 'Invoice changed',
      actor: caller.name,
      detail: `Invoice ${String(invoice.invoiceNumber)} — ${what}. Why: ${change.reason}`,
    })
    .catch((error: unknown) => {
      // The trail on the invoice is written; a missing timeline line must not undo the change.
      log.warn(
        { err: error, invoiceId: invoice.id },
        'could not note the invoice change on the job',
      );
    });
}

/* ── Xero (I1 · M7.8) ────────────────────────────────────────────────────── */

/**
 * Pushes a batch of just-sent invoices, one at a time.
 *
 * ── Why sequential and not `Promise.all` ──────────────────────────────────
 * The emails above fan out because SMTP does not care. Xero does: it enforces
 * a per-minute call ceiling per organisation, and each invoice here costs at
 * least two calls — a contact lookup and the upsert. Forty invoices fired at
 * once would trip the limiter, and the invoices that lost the race would each
 * record a rate-limit failure that looks to the office like a rejection.
 *
 * Sequential is also what makes the token refresh cheap: the first push
 * refreshes if it must and the remaining thirty-nine reuse the result.
 */
async function pushInvoicesToXero(ids: readonly string[], caller: Caller): Promise<void> {
  for (const id of ids) {
    try {
      await xeroService.pushInvoice(id);
    } catch (error) {
      /*
       * `pushInvoice` records its own outcomes and is not expected to throw.
       * This catch is for the case it does anyway — a bug, or Mongo going away
       * mid-batch — and it must not stop the remaining invoices, which have
       * already been sent to the customer either way.
       */
      log.error({ err: error, invoiceId: id, by: caller.name }, 'xero push threw');
    }
  }
}

/* ── Fetching the rendered document (M7.6) ──────────────────────────────── */

/**
 * One invoice's PDF, as a link the browser can follow.
 *
 * ── Why an existing PDF is reused rather than re-rendered ─────────────────
 * ⚠️ The stored bytes ARE the invoice. Re-rendering on every download would
 * quietly reprint the document against whatever the branding, the template and
 * the rate card say TODAY — so an invoice reprinted a year later would not match
 * the one in the builder's filing system, and the difference would surface in a
 * payment dispute rather than here. A PDF is drawn once and served forever.
 *
 * Returns `null` rather than throwing: this is called per invoice inside a
 * batch, and one brand with no template configured must not deny the other
 * forty-nine their documents.
 */
async function downloadFor(
  invoice: Invoice,
  context: Awaited<ReturnType<typeof invoiceRenderService.context>>,
): Promise<InvoiceDownload | null> {
  try {
    const key = invoice.pdfKey ?? (await invoiceRenderService.render(invoice, context));

    return {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      /*
       * Named for a filing system, not for a URL — this is what somebody sees
       * in their downloads folder and searches for a year later. Deliberately
       * the same name the emailed attachment carries, so the copy the office
       * downloads and the copy the customer received are one document with one
       * name rather than two files that have to be reconciled.
       */
      fileName: `Invoice ${await invoiceRenderService.numberLabel(invoice, context)}.pdf`,
      url: await getStorage().presignDownload(key),
    };
  } catch (error) {
    log.error({ err: error, invoiceId: invoice.id }, 'invoice pdf unavailable for download');
    return null;
  }
}

/* ── The covering email (M7.7 · M8.4) ───────────────────────────────────── */

/** What emailing one invoice did. The invoice page and the bell both read it. */
interface EmailOutcome {
  /** As the PDF prints it, prefix included. */
  invoiceNumber: string;
  accountName: string;
  /** Masked addresses that took it. */
  sentTo: string[];
  failed: Array<{ to: string; reason: string }>;
  /** Nobody on the account has an email address to send it to. */
  noRecipient: boolean;
}

/**
 * Emails one invoice to the people who pay it, and says what happened.
 *
 * `resend` is a person pressing Resend invoice: every address is tried again,
 * and the customer's portal is not told a second time.
 */
async function emailInvoice(invoice: Invoice, options: { resend: boolean }): Promise<EmailOutcome> {
  const account = await accountRepository.findById(invoice.accountId, { accountId: null });

  /*
   * Every contact ticked "Invoices", and nobody else (Matt, 7 Dec: *"invoices
   * to accounts contacts … if the emails don't go to the right place, I am
   * unable to use the system"*).
   *
   * ⚠️ There used to be a fallback to ANY contact with an email, so an
   * account with no accounts contact sent its invoices to the site
   * supervisor. That is the wrong place Matt described, so it is gone: with
   * nobody ticked the invoice is not emailed, and the invoice page says
   * nobody is ticked. A contact who switched email off in the portal is still
   * tried, so the send log says "turned off" rather than nothing at all.
   */
  const contacts = account?.contacts ?? [];
  const recipients = contacts.filter((contact) => contact.receivesInvoices && contact.email);

  const renderContext = await invoiceRenderService.context();

  // The number exactly as the attached PDF prints it, from the same context.
  const invoiceNumber = await invoiceRenderService.numberLabel(invoice, renderContext);

  const context = {
    accountName: invoice.accountName,
    invoiceNumber,
    totalIncGst: invoice.totalIncGst,
    dueOn: invoice.dueOn,
    paymentTermsDays: invoice.paymentTermsDays,
    jobNumber: invoice.jobNumber,
    poNumber: invoice.poNumber,
  };

  const outcome: EmailOutcome = {
    invoiceNumber,
    accountName: invoice.accountName,
    sentTo: [],
    failed: [],
    noRecipient: recipients.length === 0,
  };

  if (recipients.length === 0) {
    // Logged as skipped, so the invoice page can say why nothing went.
    await outboundService.send({
      event: INVOICE_EMAIL_EVENT,
      subjectKey: `invoice-sent:${invoice.id}:none`,
      recipient: { email: null, mobile: null },
      email: (to) => buildInvoiceEmail(to, context),
      accountId: invoice.accountId,
      invoiceId: invoice.id,
      jobId: invoice.jobId,
    });
    return outcome;
  }

  /*
   * M7.6 — the PDF the customer actually files.
   *
   * ⚠️ Fetched ONCE and attached to every recipient's copy. Two people at the
   * same builder get the identical document, and rendering per contact would
   * produce two objects in storage for one invoice.
   *
   * `null` where it could not be produced. That is not a reason to withhold
   * the email: the invoice has been sent, the customer needs to know, and a
   * covering note with no attachment is recoverable in a way silence is not.
   */
  const pdf = await invoiceRenderService.bytesForSending(invoice, renderContext);

  const attachments =
    pdf === null
      ? undefined
      : [
          {
            // Named for a filing system, not for a URL: this is what the
            // recipient sees in their inbox and searches for a year later.
            filename: `Invoice ${invoiceNumber}.pdf`,
            contentType: 'application/pdf',
            content: pdf,
          },
        ];

  if (pdf === null) {
    log.warn(
      { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber },
      'invoice emailed without its PDF — render unavailable',
    );
  }

  for (const contact of recipients) {
    const result = await outboundService.send({
      event: INVOICE_EMAIL_EVENT,
      // Per contact: two people at the same builder each need their own copy,
      // and each is its own row in the log.
      subjectKey: `invoice-sent:${invoice.id}:${contact.id}`,
      recipient: {
        email: contact.email,
        mobile: null,
        notifyByEmail: contact.notifyByEmail,
      },
      email: (to) => ({
        ...buildInvoiceEmail(to, context),
        ...(attachments ? { attachments } : {}),
      }),
      accountId: invoice.accountId,
      invoiceId: invoice.id,
      jobId: invoice.jobId,
      force: options.resend,
    });

    // "duplicate" is an earlier, successful send of this same invoice.
    if (result.outcome === 'sent' || result.outcome === 'duplicate') {
      outcome.sentTo.push(result.toMasked ?? '—');
    } else {
      outcome.failed.push({ to: result.toMasked ?? '—', reason: result.detail ?? 'not sent' });
    }
  }

  // The customer was told the first time; a resend is not news to them.
  if (options.resend) return outcome;

  /*
   * And in the portal, where somebody looking at their account sees it without
   * having found the email. `action` rather than `info`: an invoice is
   * something to do, and one waiting on a PO is something to do urgently.
   *
   * ⚠️ Administrators only. This went to every portal user on the account, so
   * each site supervisor got the invoice total in their inbox — the one figure
   * M1.5 says they must never see, on a screen (Invoices) they cannot open.
   */
  await notificationService.notifyAccountAdministrators({
    accountId: invoice.accountId,
    category: 'invoice',
    severity: 'action',
    title: `Invoice ${invoiceNumber} — ${invoice.totalIncGst}`,
    body: invoice.dueOn
      ? `Due ${invoice.dueOn}.${invoice.poNumber ? ` Purchase order ${invoice.poNumber}.` : ''}`
      : `Payment terms ${String(invoice.paymentTermsDays)} days.`,
    href: '/portal/invoices',
    subjectKey: `invoice-sent:${invoice.id}`,
    valueExGst: invoice.subtotalExGst,
    jobId: invoice.jobId,
    jobNumber: invoice.jobNumber,
  });

  return outcome;
}

/* ── Scoping ─────────────────────────────────────────────────────────────── */

/** "a, b and c" — for a sentence the office reads. */
function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

function isCustomer(caller: Caller): boolean {
  return caller.roles.some((role) => CUSTOMER_ROLES.has(role));
}

function scopeFor(caller: Caller): InvoiceScope {
  if (!isCustomer(caller)) return { accountId: null };
  return { accountId: caller.accountId ?? MATCHES_NOTHING };
}

/**
 * Who may change an invoice.
 *
 * A customer READS their own invoices — that is the portal. They do not send,
 * approve or record POs against them, because those are the acts that decide
 * what PlastaGo bills and when.
 */
function assertFinance(caller: Caller): void {
  if (!caller.roles.some((role) => FINANCE_ROLES.has(role))) {
    throw AppError.forbidden('Only the office can change an invoice');
  }
}

/* ── Dates ───────────────────────────────────────────────────────────────── */

function today(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

/**
 * Payment terms in CALENDAR days, not business days.
 *
 * Deliberately different from the job SLA (M2.4a), which is in business days
 * because trucks do not run at weekends. An invoice due date is a banking term
 * the customer agreed to — "7 days" means seven days.
 */
function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
