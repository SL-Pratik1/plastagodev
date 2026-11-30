import {
  BILLED_WEIGHT_SOURCE_LABELS,
  FUTILE_DECIDED_EVENT_LABELS,
  chargeQuantityProblem,
  isBigWeightDifference,
  type BilledWeightSource,
  type ExceptionReason,
  type FreightItem,
  type Job,
  type JobAreaResult,
  type JobCharge,
  type JobChargeAdded,
  type JobChargeChange,
  type JobChargeChangeResult,
  type JobChargeDraft,
  type JobChargeRemove,
  type JobComment,
  type JobCommentDraft,
  type JobDraft,
  type JobListItem,
  type JobStatus,
  type LocationSource,
  type Money,
  type PageMeta,
  type PricePreview,
  type RateCardId,
  type Role,
  type TipOffReconciliation,
  type UnofferedItems,
} from '@plastago/shared';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/app-error.js';
import { distanceKm } from '../../lib/geo.js';
import { applyRate, centsToMoney, moneyToCents } from '../../lib/money.js';
import { getMapsProvider, isPrecise, type MapsProvider } from '../../integrations/maps.js';
import { assertPlausibleReadyDate } from '../../lib/ready-date.js';
import { logger } from '../../lib/logger.js';
import { withTransaction } from '../../lib/transaction.js';
import { formatDay, jobNotices } from '../notifications/job-notices.service.js';
import { photoLinkService } from '../photo-links/photo-link.service.js';
import { outOfAreaFor, type OutOfAreaAnswer } from './out-of-area.js';
import { driverNotices } from '../notifications/driver-notices.service.js';
import { notificationService } from '../notifications/notification.service.js';
import { accountRepository } from '../accounts/account.repository.js';
// A run completes once its last stop is finished (21 Oct) — cancelled or released.
import { runRepository } from '../dispatch/run.repository.js';
import { placeService } from '../places/place.service.js';
import { freightItemService } from '../freight-items/freight-item.service.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import {
  purchaseOrderRepository,
  type BookablePurchaseOrder,
} from '../queues/purchase-order.repository.js';
import { pricingService, withAddedLine } from '../settings/pricing.service.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { invoiceService } from '../invoices/invoice.service.js';
import {
  UNSENT_STATUSES,
  invoiceRepository,
  type JobInvoiceRow,
} from '../invoices/invoice.repository.js';
import { brandRepository } from '../brands/brand.repository.js';
import {
  CHARGE_CHANGE_LABELS,
  chargeChangeRule,
  type ChargeChangeRule,
  type ChargeInvoiceForRule,
} from './charge-changes.js';
import {
  type ChargeForChange,
  type ChargeInvoice,
  areaStateOf,
  markWeighbridged,
  setBilledWeight,
  setExpectedArea,
  setExpectedWeight,
  setItemQuantity,
  shiftQuotedTotals,
  weightFactsFor,
  writeQuotedCharges,
  jobRepository,
  jobsForPurchaseOrders,
  pricingInputsFor,
  replaceQuote,
  type JobScope,
  type ListJobsQuery,
} from './job.repository.js';
import {
  isFinished,
  kgToBill,
  mayReplaceAutomatically,
  weightAtCompletion,
} from './billed-weight.js';

/**
 * A purchase order as the booking picker shows it.
 *
 * `usedByJobNumber` is why this is not just `BookablePurchaseOrder`: an order
 * already on a job cannot be booked again (one PO, one invoice), and the picker
 * has to say which job took it rather than quietly hiding the row.
 */
export interface BookablePurchaseOrderOption extends BookablePurchaseOrder {
  usedByJobNumber: number | null;
}

const log = logger.child({ module: 'jobs' });

/**
 * Jobs (M2) — the centre of the system.
 *
 * ── What this file is responsible for ─────────────────────────────────────
 * Three things a repository cannot do: deciding WHO sees which jobs, resolving
 * a booking form into a priced job, and refusing the state changes that would
 * corrupt history. Everything else is storage.
 */

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
  accountId: string | null;
}

const CUSTOMER_ADMIN: Role = 'customer-administrator';
const SITE_SUPERVISOR: Role = 'customer-site-supervisor';
const CUSTOMER_ROLES = new Set<Role>([CUSTOMER_ADMIN, SITE_SUPERVISOR]);

/** Roles that may book, cancel and reschedule on anyone's behalf. */
const OFFICE_ROLES = new Set<Role>(['super-admin', 'operations', 'office-staff', 'allocator']);

/** Which door a booking came through — the job's `bookedBySource`. */
export type JobBookingSource = 'portal' | 'office' | 'call-up';

/** What the "Job created" line in a job's history says, per door. */
const CREATED_DETAIL: Record<JobBookingSource, string> = {
  portal: 'Booked in the customer portal',
  office: 'Created in the admin console',
  'call-up': 'Booked from a call-up email',
};

/**
 * An id that matches nothing, for a customer whose session carries no account.
 *
 * ⚠️ Fail CLOSED. A customer-role caller with a null `accountId` is a broken
 * session, and the safe reading of "which account is this" with no answer is
 * "none of them" — never "all of them".
 */
const MATCHES_NOTHING = '000000000000000000000000';

/**
 * Statuses a job may be cancelled FROM.
 *
 * Completed work is a historical record: the truck went, the customer was
 * served, and the tonnage is on a diversion certificate. Cancelling that does
 * not undo any of it — it just makes the record wrong.
 */
const CANCELLABLE_FROM = ['booked', 'assigned', 'in-transit', 'arrived'] as const;

/**
 * Roles allowed to see what a job is worth.
 *
 * ⚠️ The ALLOCATOR is absent, and M1.5 is the reason: *"the allocator sees the
 * job, the site, the driver and the dates — never what it is worth."* Every one
 * of their eleven workflows is logistics; not one is commercial.
 *
 * The console already honours this — it drops the total column from the grid
 * and removes the Charges and Invoice tabs entirely — but it said so itself:
 * *"This is a UI courtesy, not a security boundary. The server must scope what
 * it returns."* It did not, so the numbers arrived anyway and were one devtools
 * panel away. This is the server doing its half.
 */
const PRICING_ROLES = new Set<Role>(['super-admin', 'operations', 'office-staff']);

const seesPricing = (caller: Caller): boolean =>
  caller.roles.some((role) => PRICING_ROLES.has(role));

/**
 * Blank the money on a job for a caller who may not see it.
 *
 * Nulled rather than omitted: the fields stay on the contract, so the console
 * renders them as "—" through `formatMoney` wherever a screen does reach for
 * one, instead of failing to parse a response with a field missing.
 */
function redactListItem<T extends JobListItem>(job: T): T {
  return { ...job, totalExGst: null };
}

export const jobService = {
  async list(
    query: ListJobsQuery,
    caller: Caller,
  ): Promise<{ data: JobListItem[]; meta: PageMeta }> {
    const page = await jobRepository.list(query, scopeFor(caller));
    if (seesPricing(caller)) return page;

    return { ...page, data: page.data.map(redactListItem) };
  },

  async get(id: string, caller: Caller): Promise<Job> {
    const job = await jobRepository.findById(id, scopeFor(caller));

    // 404, not 403. A 403 confirms the job exists, which is exactly what a
    // caller probing for another account's work wants to know.
    if (!job) throw AppError.notFound('No such job');

    // Each charge says which invoice it is on and what may be done to it (27 Nov),
    // and a per-kg job whether Set kg can still change it.
    if (seesPricing(caller)) return withWeightBilling(await withChargeChanges(job));

    // `charges` goes too: a line reading "Contamination — $90" is the price,
    // whatever the totals say. And what a per-kg job is billed on (27 Nov).
    return {
      ...redactListItem(job),
      gst: null,
      totalIncGst: null,
      charges: [],
      weightBilling: null,
    };
  },

  /**
   * M2.12 — the purchase orders a pickup can be booked against.
   *
   * ── Why this lives in the jobs domain ─────────────────────────────────────
   * Because it is a booking concern, not a review-queue one. It composes two
   * repositories — the orders on the account, and which of them a job already
   * holds — and composing repositories is what a service is for.
   *
   * Scoped through the caller's own account, so a customer administrator sees
   * their orders and nobody else's.
   */
  async purchaseOrders(
    accountId: string,
    search: string | undefined,
    caller: Caller,
  ): Promise<BookablePurchaseOrderOption[]> {
    const scope = scopeFor(caller);

    // The account is resolved through the caller's scope first, so an id that
    // is not theirs answers "none" rather than somebody else's orders.
    const account = await accountRepository.findById(accountId, { accountId: scope.accountId });
    if (!account) throw AppError.notFound('No such account');

    const orders = await purchaseOrderRepository.listForAccount(account.id, search);
    const taken = await jobsForPurchaseOrders(orders.map((order) => order.id));

    return orders.map((order) => ({
      ...order,
      /*
       * A used order is RETURNED, not filtered out. "PO-88214 is on job 61,412"
       * is the answer somebody looking for it needs; silently omitting it makes
       * them think the extraction failed and key the order in by hand.
       */
      usedByJobNumber: taken.get(order.id) ?? null,
    }));
  },

  /**
   * Jobs on an account that a newly confirmed purchase order could attach to —
   * booked before the order arrived, not cancelled, and not yet invoiced.
   *
   * Office only: this is the PO review screen's job picker. Phrased as picker
   * rows so the screen renders them as it renders account candidates.
   */
  async withoutPurchaseOrder(
    accountId: string,
  ): Promise<Array<{ id: string; label: string; detail: string }>> {
    const rows = await jobRepository.listWithoutPurchaseOrder(accountId);

    return rows.map((row) => ({
      id: row.id,
      label: `#${String(row.jobNumber)} · ${row.siteName}`,
      detail: `${row.status} · ready ${row.readyDate}`,
    }));
  },

  /**
   * Attaches a confirmed purchase order to a job that was booked without one.
   *
   * ⚠️ The job keeps its own area and bags. They were agreed when it was booked
   * and may already be priced or collected; the order's figures are what the
   * reviewer just checked against the document, and invoicing reads the order
   * through `purchaseOrderId` — so the link, not an overwrite, is the change.
   */
  async attachPurchaseOrder(
    jobId: string,
    order: { id: string; poNumber: string; accountId: string },
    caller: Caller,
  ): Promise<void> {
    const attached = await jobRepository.attachPurchaseOrder({
      jobId,
      accountId: order.accountId,
      purchaseOrderId: order.id,
      poNumber: order.poNumber,
    });

    if (!attached) {
      throw AppError.conflict(
        'That job can no longer take this purchase order — it was cancelled, invoiced or given another one',
      );
    }

    await jobRepository.appendEvent({
      jobId,
      label: 'Purchase order attached',
      actor: caller.name,
      status: null,
      detail:
        attached.previousPoNumber && attached.previousPoNumber !== order.poNumber
          ? `PO ${order.poNumber} (was "${attached.previousPoNumber}")`
          : `PO ${order.poNumber}`,
    });
  },

  /**
   * The items the booking form leaves out for this account, suburb and date
   * (23 Nov): Single Rate items the account's rate card has no price for in
   * the suburb's zone. The account is resolved through the caller's scope,
   * exactly as a booking is, and the suburb must be one that is serviced.
   */
  async unofferedItems(
    query: { accountId: string; placeId: string; readyDate: string },
    caller: Caller,
  ): Promise<UnofferedItems> {
    const scope = scopeFor(caller);
    const account = await accountRepository.findById(query.accountId, {
      accountId: scope.accountId,
    });
    if (!account) throw AppError.notFound('No such account');
    const place = await placeService.require(query.placeId);

    return {
      freightItemIds: await pricingService.unofferedItemIds(
        account.rateCardId,
        place.zoneId,
        query.readyDate,
      ),
    };
  },

  /**
   * M2.1 / M6.9 — the estimate shown BEFORE saving.
   *
   * Runs the same `pricingService.quote` the create below runs, on purpose: if
   * the preview and the saved job could disagree, the number the office quoted
   * down the phone would not be the number on the invoice.
   */
  async preview(draft: JobDraft, caller: Caller): Promise<PricePreview> {
    const { account, place, purchaseOrder } = await resolveDraft(draft, caller);
    const quantities = quantitiesFor(draft, purchaseOrder);

    const quote = await pricingService.quote({
      rateCardId: account.rateCardId,
      zoneId: place.zoneId,
      expectedAreaM2: quantities.expectedAreaM2,
      expectedWeightKg: draft.expectedWeightKg ?? null,
      bagCount: quantities.bagCount,
      freightItemId: draft.freightItemId,
      itemQuantity: draft.itemQuantity,
      // M6.2 — the SAME date `create` below prices on, so the estimate the
      // office reads out cannot differ from the job that gets saved.
      onDate: draft.readyDate,
    });

    // Out of area (25 Nov): the charge booking will add, shown before it is made.
    const outOfArea = await estimateOutOfArea(draft, place, account.rateCardId);
    if (outOfArea?.kind !== 'outside') return { ...quote, outOfArea };
    return {
      ...withAddedLine(quote, {
        code: OUT_OF_AREA_CODE,
        description: outOfArea.description,
        quantity: outOfArea.km,
        unitRate: centsToMoney(Math.round(moneyToCents(outOfArea.amountExGst) / outOfArea.km)),
        amount: outOfArea.amountExGst,
      }),
      outOfArea: {
        kind: 'outside',
        km: outOfArea.km,
        zoneLabel: outOfArea.zoneLabel,
        amountExGst: outOfArea.amountExGst,
      },
    };
  },

  /**
   * M2.6 — the new pickup a futile review's "Rescheduled" outcome promises.
   *
   * ── Why a NEW job rather than moving the old one back ─────────────────────
   * The futile job is finished work: the truck went, the driver attended, and
   * the $120 fee is already on it. Invoicing accepts `completed`, `admin-complete`
   * and `futile` — not `cancelled` and not `booked` — so putting the job back to
   * `booked` would take the fee off the invoice run until the re-attempt
   * completes, which is exactly what "the fee applies either way" rules out.
   * A second job also matches what the screen says: *"Rescheduling books a new
   * pickup."*
   *
   * ⚠️ The purchase order LINK is deliberately not carried. `purchaseOrderId`
   * is unique across jobs (`purchase_order_unique`), and the futile job still
   * holds it. The PO NUMBER comes across, because that is the string the
   * builder's accounts system matches on.
   *
   * Priced fresh on the new ready date, like any booking — the quote is taken
   * on the day the work will happen.
   */
  async rebookFromFutile(
    originalJobId: string,
    newReadyDate: string,
    caller: Caller,
  ): Promise<JobListItem> {
    const original = await jobRepository.findById(originalJobId, scopeFor(caller));
    if (!original) throw AppError.notFound('No such job');

    const place = await placeService.findForJob(original.suburb, original.postcode);
    if (!place) {
      // Refusing beats booking a pickup into somewhere we no longer go.
      throw AppError.validation(
        `${original.suburb} is not a suburb we service any more, so this pickup cannot be rebooked`,
        [{ path: 'newReadyDate', message: 'Book this one by hand against a serviced suburb' }],
      );
    }

    const rebooked = await this.create(
      {
        accountId: original.accountId,
        siteName: original.siteName,
        lotNumber: original.lotNumber ?? '',
        addressLine: original.addressLine,
        placeId: place.id,
        builderName: original.builderName,
        accessNotes: original.accessNotes,
        gateHours: original.gateHours ?? '',
        inductionRequired: original.inductionRequired,
        craneAvailable: original.craneAvailable,
        siteContactName: original.siteContactName ?? '',
        siteContactMobile: original.siteContactMobile ?? '',
        siteContactEmail: original.siteContactEmail ?? '',
        poNumber: original.poNumber ?? '',
        purchaseOrderId: null,
        readyDate: newReadyDate,
        serviceLevel: original.serviceLevel,
        freightItemId: original.freightItemId,
        // The same two bins are still on site to collect (6 Nov).
        itemQuantity: original.itemQuantity,
        expectedAreaM2: original.expectedAreaM2 ?? 0,
        expectedWeightKg: original.expectedWeightKg ?? null,
        bagCount: original.bagCount,
        notes: original.notes,
      },
      caller,
    );

    // Both timelines have to say where the other went, or the pair is
    // unreadable six months later.
    await jobRepository.appendEvent({
      jobId: originalJobId,
      label: FUTILE_DECIDED_EVENT_LABELS.rescheduled,
      actor: caller.name,
      status: null,
      detail: `New pickup #${String(rebooked.jobNumber)}, ready ${newReadyDate}`,
    });

    await jobRepository.appendEvent({
      jobId: rebooked.id,
      label: 'Rebooked from a futile pickup',
      actor: caller.name,
      status: null,
      detail: `Replaces job #${String(original.jobNumber)}`,
    });

    log.info(
      {
        originalJobId,
        originalJobNumber: original.jobNumber,
        jobId: rebooked.id,
        jobNumber: rebooked.jobNumber,
        newReadyDate,
      },
      'futile pickup rebooked',
    );

    return rebooked;
  },

  /**
   * The futile review closed WITHOUT a new pickup — the other half of
   * `rebookFromFutile`.
   *
   * A rebook always wrote on the original job's timeline; a cancel wrote
   * nothing, so the job page went on telling people to "decide it in Futile
   * review" after it had been decided. See `FUTILE_DECIDED_EVENT_LABELS`.
   */
  /**
   * Re-price a job nobody has invoiced yet, on its own inputs and the given
   * rate card.
   *
   * Two callers: a customer correcting the m² on a pickup — the invoice is that
   * figure × the rate, so the booked price would be wrong — and the office
   * moving a customer to another rate card and opting their open jobs in.
   *
   * Null when the job has reached an invoice in the meantime: a figure the
   * customer has been sent never moves.
   */
  async reprice(
    jobId: string,
    rateCardId: RateCardId,
    change: { actor: string; reason: string },
  ): Promise<{ jobNumber: number; previous: Money; next: Money } | null> {
    const job = await pricingInputsFor(jobId);
    if (!job) throw AppError.notFound('No such job');

    const { preview, appliedRate } = await pricingService.quoteWithAppliedRate({
      rateCardId,
      zoneId: job.zoneId,
      expectedAreaM2: job.expectedAreaM2,
      expectedWeightKg: job.expectedWeightKg,
      bagCount: job.bagCount,
      freightItemId: job.freightItemId,
      itemQuantity: job.itemQuantity,
      // Its own ready date, as when it was booked (M6.2).
      onDate: job.readyDate,
    });

    const replaced = await replaceQuote(jobId, {
      totals: preview,
      appliedRate,
      lines: preview.lines,
    });
    if (!replaced) return null;

    if (moneyToCents(preview.subtotalExGst) !== moneyToCents(job.totalExGst)) {
      await jobRepository.appendEvent({
        jobId,
        label: 'Price updated',
        actor: change.actor,
        status: null,
        detail: `${change.reason} — $${job.totalExGst} → $${preview.subtotalExGst} ex GST`,
      });
      // A percentage charge is a share of THIS price — it moves with it (27 Nov).
      await reworkPercentageCharges(jobId, preview.subtotalExGst, change.actor);
    }

    return { jobNumber: job.jobNumber, previous: job.totalExGst, next: preview.subtotalExGst };
  },

  /**
   * The job's public link (Matt, 16 Nov: "Show public job link in job card").
   * Made on first use and the same every time after — the link the invoice
   * prints — so copying it twice never hands out two different links.
   */
  async publicLink(id: string, caller: Caller): Promise<{ url: string }> {
    const job = await jobRepository.findSummary(id, scopeFor(caller));
    if (!job) throw AppError.notFound('No such job');
    return { url: await photoLinkService.urlForJob(id) };
  },

  /**
   * Email an approved contamination or extra-bags charge to the customer
   * again (Matt, 16 Nov: "an option to resend … additional charge job
   * notifications"). The office only — it is about money.
   */
  async resendChargeEmail(
    id: string,
    chargeId: string,
    caller: Caller,
  ): Promise<{ sent: boolean; to: string | null; detail: string | null }> {
    if (!seesPricing(caller)) throw AppError.forbidden('Only the office can resend a charge email');
    const job = await jobRepository.findSummary(id, scopeFor(caller));
    if (!job) throw AppError.notFound('No such job');

    const result = await jobNotices.resendChargeEmail(id, chargeId);
    if (!result) {
      throw AppError.conflict(
        'Only an approved contamination or extra-bags charge has an email to send',
      );
    }
    return {
      sent: result.outcome === 'sent',
      to: result.toMasked,
      detail: result.outcome === 'sent' ? null : (result.detail ?? 'It could not be sent'),
    };
  },

  /**
   * "Set m²" on the office job page (23 Oct).
   *
   * A purchase order can arrive with no m², and a job booked against it then
   * has no area to price — the m² charge simply went missing from the invoice.
   * The office sets it here, the job is re-priced on the card that priced it,
   * and a completed job held for it is invoiced there and then.
   *
   * Refused once the job is on an invoice: a figure the customer has been sent
   * never moves.
   */
  async setArea(id: string, expectedAreaM2: number, caller: Caller): Promise<JobAreaResult> {
    if (!seesPricing(caller)) {
      throw AppError.forbidden("Only the office can set a job's m² — it changes the price");
    }

    const job = await jobRepository.findSummary(id, scopeFor(caller));
    const state = await areaStateOf(id);
    if (!job || !state) throw AppError.notFound('No such job');

    if (state.status === 'cancelled') {
      throw AppError.conflict('That job is cancelled, so its m² no longer matters');
    }
    if (state.invoiceStatus !== 'not-invoiced') {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} is already on an invoice, so its m² can't change now`,
      );
    }

    if (!(await setExpectedArea(id, expectedAreaM2))) {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} was invoiced or cancelled a moment ago — reload it`,
      );
    }

    await jobRepository.appendEvent({
      jobId: id,
      label: 'm² set',
      actor: caller.name,
      status: null,
      detail:
        state.expectedAreaM2 === null
          ? `${String(expectedAreaM2)} m²`
          : `${String(state.expectedAreaM2)} → ${String(expectedAreaM2)} m²`,
    });

    // The card that priced it — moving it to another card is a separate decision.
    const rateCardId =
      state.rateCardId ??
      (await accountRepository.findById(job.accountId, { accountId: null }))?.rateCardId ??
      null;
    const repriced =
      rateCardId === null
        ? null
        : await jobService.reprice(id, rateCardId, {
            actor: caller.name,
            reason: `m² set to ${String(expectedAreaM2)}`,
          });

    // A completed job held for its m² goes out now — see `invoiceCompletedJob`.
    const invoice =
      state.status === 'completed'
        ? await invoiceService.invoiceCompletedJob(id)
        : { invoiced: [], held: [] };

    return {
      totalExGst: repriced?.next ?? job.totalExGst,
      invoiced: invoice.invoiced,
      held: invoice.held,
      // 27 Nov — so the screen can say which went out and which wait for approval.
      ...('sent' in invoice ? { sent: invoice.sent, waiting: invoice.waiting } : {}),
    };
  },

  /**
   * "Change quantity" on the office job page (6 Nov) — two hook bins found on
   * a site booked for one.
   *
   * Set-price items only: a plasterboard job is priced on its m² or weight,
   * so a count would change nothing and mislead the driver. The job is
   * re-priced on the card that priced it, exactly as "Set m²" does.
   *
   * Refused once the job is on an invoice — a figure the customer has been
   * sent never moves — and on a cancelled job. Nothing is invoiced from here:
   * unlike a missing m², a quantity is never what holds an invoice back.
   */
  /**
   * "Set kg" on the office job page (Matt, 16 Nov) — for a job charged per kg,
   * exactly as "Set m²" is for one charged per m²: re-priced on the card that
   * priced it, and a completed job held for its kg is invoiced there and then.
   *
   * ── Before the pickup and after it (27 Nov) ───────────────────────────────
   * Before, it corrects the BOOKED kg — the crane scale or the weighbridge
   * still replaces it. After, it is the kg the customer is billed on, it is
   * the office's, and no later crane reading or weighbridge docket changes it.
   * It may change while the invoice billing it is unsent; once that invoice is
   * sent it is locked.
   */
  async setWeight(id: string, expectedWeightKg: number, caller: Caller): Promise<JobAreaResult> {
    if (!seesPricing(caller)) {
      throw AppError.forbidden("Only the office can set a job's kg — it changes the price");
    }

    const job = await jobRepository.findSummary(id, scopeFor(caller));
    const state = await areaStateOf(id);
    if (!job || !state) throw AppError.notFound('No such job');

    if (state.status === 'cancelled') {
      throw AppError.conflict('That job is cancelled, so its kg no longer matters');
    }

    if (isFinished(state.status)) {
      const outcome = await this.applyBilledWeight(id, expectedWeightKg, 'office', caller.name);
      if (outcome.kind === 'sent') {
        throw AppError.conflict(
          `Invoice ${outcome.invoiceLabel} for job #${String(job.jobNumber)} has been sent, so its kg can't change now`,
        );
      }
      if (outcome.kind === 'skipped') throw AppError.conflict(outcome.reason);

      // A completed job held for its kg goes out now — see `invoiceCompletedJob`.
      const invoice =
        state.status === 'completed' && state.invoiceStatus === 'not-invoiced'
          ? await invoiceService.invoiceCompletedJob(id)
          : { invoiced: [], held: [] };
      const fresh = await jobRepository.findSummary(id, scopeFor(caller));
      return {
        totalExGst: fresh?.totalExGst ?? job.totalExGst,
        invoiced: invoice.invoiced,
        held: invoice.held,
        ...('sent' in invoice ? { sent: invoice.sent, waiting: invoice.waiting } : {}),
      };
    }

    if (state.invoiceStatus !== 'not-invoiced') {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} is already on an invoice, so its kg can't change now`,
      );
    }

    if (!(await setExpectedWeight(id, expectedWeightKg))) {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} was invoiced or cancelled a moment ago — reload it`,
      );
    }

    await jobRepository.appendEvent({
      jobId: id,
      label: 'kg set',
      actor: caller.name,
      status: null,
      detail:
        state.expectedWeightKg === null
          ? `${String(expectedWeightKg)} kg`
          : `${String(state.expectedWeightKg)} → ${String(expectedWeightKg)} kg`,
    });

    const rateCardId =
      state.rateCardId ??
      (await accountRepository.findById(job.accountId, { accountId: null }))?.rateCardId ??
      null;
    const repriced =
      rateCardId === null
        ? null
        : await jobService.reprice(id, rateCardId, {
            actor: caller.name,
            reason: `kg set to ${String(expectedWeightKg)}`,
          });

    // A completed job held for its kg goes out now — see `invoiceCompletedJob`.
    const invoice =
      state.status === 'completed'
        ? await invoiceService.invoiceCompletedJob(id)
        : { invoiced: [], held: [] };

    return {
      totalExGst: repriced?.next ?? job.totalExGst,
      invoiced: invoice.invoiced,
      held: invoice.held,
      // 27 Nov — so the screen can say which went out and which wait for approval.
      ...('sent' in invoice ? { sent: invoice.sent, waiting: invoice.waiting } : {}),
    };
  },

  /**
   * Bill a per-kg job on this kg, from this source (Matt, 27 Nov) — the one
   * write every path goes through: completion, the tip-off, and Set kg.
   *
   *  • An automatic figure never replaces an office one (checked in the write).
   *  • Once the invoice billing it is sent, nothing changes — the caller is
   *    told, and says so to whoever needs to know.
   *  • On no invoice yet, the job is re-priced as a whole. On an unsent one,
   *    its kg line is re-priced at its own rate (an office price edit stands),
   *    the job's price and percentage charges follow, and the invoice is
   *    rebuilt — or everything is put back.
   */
  async applyBilledWeight(
    jobId: string,
    kg: number,
    source: BilledWeightSource,
    actor: string,
  ): Promise<BilledWeightOutcome> {
    const facts = await weightFactsFor(jobId);
    if (!facts) return { kind: 'skipped', jobNumber: null, reason: 'No such job' };
    const jobNumber = facts.jobNumber;
    if (!facts.weightPriced) {
      return { kind: 'skipped', jobNumber, reason: `Job #${String(jobNumber)} is not charged per kg` };
    }
    if (facts.status === 'cancelled') {
      return { kind: 'skipped', jobNumber, reason: 'That job is cancelled, so its kg no longer matters' };
    }

    const automatic = source !== 'office';
    const current = kgToBill(facts);
    if (automatic && !mayReplaceAutomatically(facts.billedWeightSource)) {
      return { kind: 'kept-office', jobNumber, officeKg: current };
    }

    const { charge, invoice } = await weightChargeInvoice(jobId);
    if (invoice?.rule.sent) {
      return { kind: 'sent', jobNumber, billedKg: current, invoiceLabel: invoice.rule.label };
    }
    if (current === kg && facts.billedWeightSource === source) return { kind: 'unchanged', jobNumber };

    const previous = { kg: facts.billedWeightKg, source: facts.billedWeightSource };
    if (!(await setBilledWeight(jobId, { kg, source }, { unlessOffice: automatic }))) {
      return automatic
        ? { kind: 'kept-office', jobNumber, officeKg: current }
        : { kind: 'skipped', jobNumber, reason: 'That job was cancelled a moment ago — reload it' };
    }

    try {
      // Only the source moved (e.g. booked kg confirmed): the price already says it.
      if (charge?.quantity !== kg) {
        await repriceForWeight(
          { id: jobId, jobNumber, invoiced: facts.invoiceStatus !== 'not-invoiced' },
          kg,
          { charge, invoice },
          actor,
          `kg set to ${String(kg)} — ${BILLED_WEIGHT_SOURCE_LABELS[source]}`,
        );
      }
    } catch (error) {
      await setBilledWeight(jobId, previous, { unlessOffice: false });
      throw error;
    }

    // "Expected" confirmed as it was booked says nothing worth a timeline line.
    if (current !== kg || source !== 'expected') {
      await jobRepository.appendEvent({
        jobId,
        label: 'kg updated',
        actor,
        status: null,
        detail: `${current === null ? 'No kg' : `${String(current)} kg`} → ${String(kg)} kg — ${BILLED_WEIGHT_SOURCE_LABELS[source]}${source === 'weighbridge-split' ? ' (estimated)' : ''}`,
      });
    }
    log.info({ jobId, jobNumber, from: current, to: kg, source, actor }, 'billed kg updated');
    return { kind: 'updated', jobNumber, from: current, to: kg, source };
  },

  /**
   * The kg a per-kg job is billed on when it is finished (27 Nov) — the bags'
   * crane-scale kg, else the kg it was booked at — before it is invoiced.
   *
   * ⚠️ Never throws. The completion is written; the invoice still waits for
   * a kg it lacks, and the office is told by the billing that follows.
   */
  async settleBilledWeight(jobId: string, actor: string): Promise<void> {
    try {
      const facts = await weightFactsFor(jobId);
      const target = facts ? weightAtCompletion(facts) : null;
      if (!target) return;
      await this.applyBilledWeight(jobId, target.kg, target.source, actor);
    } catch (error) {
      log.error({ err: error, jobId }, 'could not settle the billed kg at completion');
    }
  },

  /**
   * A weighbridge docket has been recorded (27 Nov): bill each per-kg job on
   * what it says, where the rule allows, and tell the office what changed —
   * or why nothing could.
   *
   *  • A crane-weighed job keeps its crane kg.
   *  • Alone on the truck → the whole docket, actual.
   *  • A share → the split, estimated — but only when every unweighed job on
   *    the truck had a size; otherwise the share could carry another job's
   *    weight (a hook bin's), and it stays on its booked kg for the office.
   *  • No share (no m²) or a share of 0 kg → its booked kg stays.
   *
   * With "Send automatically", an invoice that was waiting for this docket goes.
   *
   * ⚠️ Never throws: the driver is standing at the weighbridge and the docket
   * is already written.
   */
  async billFromTipOff(input: {
    stops: ReadonlyArray<{ jobId: string; jobNumber: number; chargedPerKg?: boolean }>;
    lines: TipOffReconciliation['lines'];
    actor: string;
    at: Date;
  }): Promise<void> {
    const perKg = input.stops.filter((stop) => stop.chargedPerKg === true);
    if (perKg.length === 0) return;

    try {
      await markWeighbridged(
        perKg.map((stop) => stop.jobId),
        input.at,
      );
    } catch (error) {
      log.error({ err: error }, 'could not stamp the jobs a weighbridge docket reached');
    }

    const lines = new Map(input.lines.map((line) => [line.jobId, line]));
    // A share is only trusted when every unweighed stop took one — see above.
    const splitTrusted = !input.lines.some(
      (line) => line.measuredKg === null && line.imputedKg === null && line.wholeLoad !== true,
    );

    for (const stop of perKg) {
      const line = lines.get(stop.jobId);
      if (!line || line.measuredKg !== null) continue;

      try {
        const facts = await weightFactsFor(stop.jobId);
        if (!facts) continue;
        const booked = kgToBill(facts);
        const share = line.imputedKg;

        if (share === null || share <= 0 || (!splitTrusted && line.wholeLoad !== true)) {
          await weighbridgeBell(stop, input.at, {
            title: `Job #${String(stop.jobNumber)} — kg not changed by the weighbridge`,
            body: [
              share === null
                ? 'It has no m², so the weighbridge figure could not be shared to it.'
                : share <= 0
                  ? 'Its share of the weighbridge came to 0 kg.'
                  : `The truck also carried a job with no size, so its share of the weighbridge (${String(share)} kg) can’t be trusted.`,
              `It stays on ${booked === null ? 'no kg' : `${String(booked)} kg`}. Check it before you send the invoice, and use Set kg if it needs changing.`,
            ].join(' '),
          });
          continue;
        }

        const source: BilledWeightSource = line.wholeLoad === true ? 'weighbridge' : 'weighbridge-split';
        const outcome = await this.applyBilledWeight(stop.jobId, share, source, input.actor);
        const weighbridge =
          source === 'weighbridge'
            ? `The weighbridge (the only job on the truck) says ${String(share)} kg.`
            : `Its weighbridge split (estimated) is ${String(share)} kg.`;

        if (outcome.kind === 'updated') {
          const expected = facts.expectedWeightKg;
          const far = isBigWeightDifference(expected, share);
          await weighbridgeBell(stop, input.at, {
            title: `Job #${String(stop.jobNumber)} — kg updated from the weighbridge`,
            body: [
              `${weighbridge} The invoice now bills ${String(share)} kg instead of ${booked === null ? 'no kg' : `${String(booked)} kg`}.`,
              far && expected !== null ? `That is far from the expected ${String(expected)} kg.` : '',
              'Check it before you send it.',
            ]
              .filter((part) => part !== '')
              .join(' '),
          });
          await invoiceService.sendWeighedInvoice(stop.jobId);
        } else if (outcome.kind === 'unchanged') {
          await invoiceService.sendWeighedInvoice(stop.jobId);
        } else if (outcome.kind === 'kept-office') {
          await weighbridgeBell(stop, input.at, {
            title: `Job #${String(stop.jobNumber)} — your kg stays`,
            body: `${weighbridge} You set ${outcome.officeKg === null ? 'its kg' : `${String(outcome.officeKg)} kg`} with Set kg, so that stays.`,
          });
        } else if (outcome.kind === 'sent') {
          await weighbridgeBell(stop, input.at, {
            title: `Job #${String(stop.jobNumber)} — invoice already sent`,
            body: `${weighbridge} Invoice ${outcome.invoiceLabel} was already sent at ${outcome.billedKg === null ? 'its kg' : `${String(outcome.billedKg)} kg`}, so it was not changed. Fix it in Xero if it needs changing.`,
          });
        }
      } catch (error) {
        log.error({ err: error, jobId: stop.jobId }, 'could not bill a job on its weighbridge figure');
        await weighbridgeBell(stop, input.at, {
          title: `Job #${String(stop.jobNumber)} — weighbridge kg not applied`,
          body: `The weighbridge figure could not be put on its invoice${error instanceof AppError ? `: ${error.message}` : ''}. Check the kg on the job before you send it.`,
        });
      }
    }
  },

  async setQuantity(id: string, itemQuantity: number, caller: Caller): Promise<JobAreaResult> {
    if (!seesPricing(caller)) {
      throw AppError.forbidden(
        "Only the office can change a job's quantity — it changes the price",
      );
    }

    const job = await jobRepository.findSummary(id, scopeFor(caller));
    const state = await areaStateOf(id);
    if (!job || !state) throw AppError.notFound('No such job');

    if (state.status === 'cancelled') {
      throw AppError.conflict('That job is cancelled, so its quantity no longer matters');
    }
    if (state.invoiceStatus !== 'not-invoiced') {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} is already on an invoice, so its quantity can't change now`,
      );
    }

    // Read whether or not it is switched off — the job already has it.
    const item = await freightItemRepository.findById(state.freightItemId);
    if (!item) throw AppError.conflict('This job’s freight item no longer exists — rebook it');
    if (item.pricing !== 'set-price') {
      throw AppError.validation(`${item.name} is priced on its m² or weight, not by quantity`, [
        { path: 'itemQuantity', message: `${item.name} is not charged per item` },
      ]);
    }

    // Saving the same number again changes nothing and says nothing.
    if (itemQuantity === state.itemQuantity) {
      return { totalExGst: job.totalExGst, invoiced: [], held: [] };
    }

    // The card that priced it — moving it to another card is a separate decision.
    const rateCardId =
      state.rateCardId ??
      (await accountRepository.findById(job.accountId, { accountId: null }))?.rateCardId ??
      null;

    /*
     * ⚠️ Priced BEFORE anything is written. If the card no longer offers this
     * bin, the quote refuses (422, naming the item) and the job keeps its old
     * count — never "3 bins" saved at the price of one.
     */
    const inputs = await pricingInputsFor(id);
    if (rateCardId !== null && inputs) {
      await pricingService.quote({
        rateCardId,
        zoneId: inputs.zoneId,
        expectedAreaM2: inputs.expectedAreaM2,
        expectedWeightKg: inputs.expectedWeightKg,
        bagCount: inputs.bagCount,
        freightItemId: inputs.freightItemId,
        itemQuantity,
        onDate: inputs.readyDate,
      });
    }

    if (!(await setItemQuantity(id, itemQuantity))) {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} was invoiced or cancelled a moment ago — reload it`,
      );
    }

    await jobRepository.appendEvent({
      jobId: id,
      label: 'Quantity changed',
      actor: caller.name,
      status: null,
      detail: `${item.name}: ${String(state.itemQuantity)} → ${String(itemQuantity)}`,
    });

    const repriced =
      rateCardId === null
        ? null
        : await jobService.reprice(id, rateCardId, {
            actor: caller.name,
            reason: `quantity set to ${String(itemQuantity)}`,
          });

    log.info(
      { jobId: id, jobNumber: job.jobNumber, from: state.itemQuantity, to: itemQuantity },
      'job quantity changed',
    );

    return { totalExGst: repriced?.next ?? job.totalExGst, invoiced: [], held: [] };
  },

  async recordFutileClosed(jobId: string, note: string | null, caller: Caller): Promise<void> {
    await jobRepository.appendEvent({
      jobId,
      label: FUTILE_DECIDED_EVENT_LABELS.cancelled,
      actor: caller.name,
      status: null,
      detail: note,
    });
  },

  /**
   * M2.1 — book a pickup.
   *
   * ── Why the job number is taken before the job is written ─────────────────
   * `takeNextNumber` is an atomic `$inc`, so two simultaneous bookings can never
   * receive the same number (M1.4). The cost is that a failed create burns a
   * number — a gap in the sequence. That is the right trade: a gap is a
   * curiosity, a collision is a reconciliation nobody can unpick.
   *
   * ── `source` — which door the booking came through ────────────────────────
   * Read off the caller by default: a customer booked in the portal, anyone else
   * in the console. A call-up books as the OFFICE identity whatever door it came
   * through (see `actorFor` in the call-up service), so it says so here —
   * otherwise a supervisor's portal call-up and a builder's email were both
   * recorded as "Created in the admin console". Never taken from a request body:
   * it is not on `JobDraft`, so nobody can claim a door they did not use.
   */
  async create(
    draft: JobDraft,
    caller: Caller,
    source?: JobBookingSource,
    options?: {
      /**
       * Set by the two booking FORMS — the office's and the portal's. A
       * call-up or a futile rebook carries whatever area its source had.
       */
      requireArea?: boolean;
    },
  ): Promise<JobListItem> {
    const bookedVia: JobBookingSource = source ?? (isCustomer(caller) ? 'portal' : 'office');

    // Before anything is priced off it — the quote below is taken ON this date.
    assertPlausibleReadyDate(draft.readyDate);

    const { account, place, purchaseOrder, item } = await resolveDraft(draft, caller);

    if (account.status !== 'active') {
      throw AppError.conflict(
        `${account.name} is not an active account, so a pickup cannot be booked against it`,
      );
    }

    const slaBusinessDays = await settingsRepository.slaBusinessDays();
    const quantities = quantitiesFor(draft, purchaseOrder);

    const { preview: quote, appliedRate } = await pricingService.quoteWithAppliedRate({
      rateCardId: account.rateCardId,
      zoneId: place.zoneId,
      expectedAreaM2: quantities.expectedAreaM2,
      expectedWeightKg: draft.expectedWeightKg ?? null,
      bagCount: quantities.bagCount,
      freightItemId: draft.freightItemId,
      itemQuantity: draft.itemQuantity,
      /*
       * ⚠️ M6.2 — priced on the READY DATE, not on today.
       *
       * A pickup booked in September for an October ready date is priced on
       * October's schedule, because that is when the work happens and that is
       * what the office quoted. `appliedRate` freezes the result onto the job,
       * so a schedule issued later cannot move this figure.
       */
      onDate: draft.readyDate,
    });

    /*
     * Matt, 21 Oct: m² is asked of every customer not on fixed price, and it
     * must be exact — *"if we expect 972.62"* — because the invoice is that
     * figure × the rate. A purchase order supplies its own area, so only a
     * booking typed without one is held to this.
     */
    if (
      options?.requireArea === true &&
      purchaseOrder === null &&
      quote.areaPriced &&
      quantities.expectedAreaM2 === null
    ) {
      throw AppError.validation('Enter the exact square metres', [
        {
          path: 'expectedAreaM2',
          message: 'Enter the exact square metres, e.g. 972.62 — this pickup is charged per m²',
        },
      ]);
    }

    /*
     * I3 — the pin, resolved BEFORE the number is taken.
     *
     * Deliberately outside the transaction below and ahead of the job number:
     * a network call inside a transaction holds it open for as long as Google
     * takes, and a number taken before a step that can be slow is a number
     * wasted if the request is abandoned. This step cannot fail the booking in
     * any case — see `resolveLocation`.
     */
    /*
     * Matt, 16 Nov: "m2 or kg is entered depending on what that Freight Item
     * calls for" — a pickup charged per kg is held to its kg, as one charged
     * per m² is to its m².
     */
    if (
      options?.requireArea === true &&
      quote.weightPriced &&
      !(
        draft.expectedWeightKg !== null &&
        draft.expectedWeightKg !== undefined &&
        draft.expectedWeightKg > 0
      )
    ) {
      throw AppError.validation('Enter the weight in kg', [
        {
          path: 'expectedWeightKg',
          message: 'Enter the kg — this pickup is charged per kg',
        },
      ]);
    }

    const location = await resolveLocation(draft, place);

    const jobNumber = await settingsRepository.takeNextNumber('nextJobNumber');

    /*
     * The job and its opening event are ONE unit of work.
     *
     * A job with no "Job created" line is a job whose timeline lies about where
     * it came from, and M2.3's whole purpose is that the timeline is complete.
     * So both writes happen inside `withTransaction`: a real transaction where
     * the deployment supports one, and where it does not — a standalone MongoDB,
     * which is what runs in development — the PARENT is written first and
     * `compensate` removes it, so a failure leaves nothing rather than half.
     */
    let createdId: string | null = null;

    const created = await withTransaction(
      async () =>
        jobRepository
          .create({
            jobNumber,
            accountId: account.id,
            accountName: account.name,
            /*
             * The FREIGHT ITEM's brand, not the customer's (Matt, 6 Nov: *"it's
             * the product that's getting sold — it is defining what the brand
             * is"*). Frozen here like the zone: the invoice and certificate read
             * the job's brand, so changing the item later never re-brands it.
             */
            brandId: item.brandId,
            builderName: draft.builderName.trim(),
            siteName: draft.siteName.trim(),
            lotNumber: draft.lotNumber.trim() || null,
            addressLine: draft.addressLine.trim(),
            // From the PICKED suburb, never from typed text. The zone prices the
            // job (M6.3) and the pin plots it, and neither can be guessed.
            suburb: place.suburb,
            postcode: place.postcode,
            zoneId: place.zoneId,
            latitude: location.latitude,
            longitude: location.longitude,
            locationSource: location.locationSource,
            accessNotes: draft.accessNotes.trim(),
            gateHours: draft.gateHours.trim() || null,
            inductionRequired: draft.inductionRequired,
            craneAvailable: draft.craneAvailable,
            siteContactName: draft.siteContactName.trim() || null,
            siteContactMobile: draft.siteContactMobile.trim() || null,
            siteContactEmail: draft.siteContactEmail.trim() || null,
            // The order's own number wins where there is one: that is the string
            // the builder's accounts system matches, and a typed copy can differ
            // from it by a character (Matt, 9:56).
            poNumber: purchaseOrder ? purchaseOrder.poNumber : draft.poNumber.trim() || null,
            purchaseOrderId: purchaseOrder?.id ?? null,
            // Who actually keyed it in. Stays the office user even where the
            // scoping id below belongs to somebody else — the two answer different
            // questions, and the model says so.
            bookedByName: caller.name,
            /*
             * Who may SEE this job (an authorisation field — see the model).
             *
             * A portal booking scopes to whoever made it. An office booking has
             * no such person, and a null is invisible to every supervisor — the
             * safe direction, and still the answer for a phone booking.
             *
             * ⚠️ The exception is an order that named a supervisor. Matt, 33:57:
             * *"that job should get assigned to that site supervisor… they get an
             * email and able to log in in the system and see all these job
             * details."* Without this the office confirms the order, the job is
             * created, and the one person who needs to see it cannot — which is
             * indistinguishable from the feature not existing.
             */
            bookedByUserId: isCustomer(caller)
              ? caller.userId
              : (purchaseOrder?.siteSupervisorUserId ?? null),
            bookedBySource: bookedVia,
            readyDate: draft.readyDate,
            // M2.4a — the SLA is in BUSINESS days, from the customer's ready date.
            targetDate: addBusinessDays(draft.readyDate, slaBusinessDays),
            serviceLevel: draft.serviceLevel,
            freightItemId: draft.freightItemId,
            itemQuantity: draft.itemQuantity,
            /*
             * Frozen from the order, exactly like the zone above. Not re-read
             * through `purchaseOrderId` at invoice time: an order corrected next
             * year must not re-price a job already collected and invoiced.
             */
            expectedAreaM2: quantities.expectedAreaM2,
            // Per-kg pricing (16 Nov). Null when not, or not said yet.
            expectedWeightKg:
              draft.expectedWeightKg !== undefined &&
              draft.expectedWeightKg !== null &&
              draft.expectedWeightKg > 0
                ? draft.expectedWeightKg
                : null,
            bagCount: quantities.bagCount,
            notes: draft.notes.trim(),
            totalExGst: quote.subtotalExGst,
            gst: quote.gst,
            totalIncGst: quote.totalIncGst,
            /*
             * ⚠️ M6.2 — the rates that produced those totals, frozen on the job
             * for exactly the same reason as the zone and the area above.
             *
             * This is what lets a rate be changed at all. A credit note or a
             * reprint reads these figures instead of asking the rate tables
             * again, so a schedule issued next March cannot move a line on an
             * invoice the customer has already paid — and a retired rate card
             * does not take its history with it.
             */
            appliedRate,
            /*
             * M4.8b — the account's rule, resolved NOW and stored on the job.
             *
             * Never read live from the account afterwards: a job booked today
             * under today's rule must still show today's rule when it is audited
             * next year. Re-deriving it would let a settings change rewrite the
             * past and make a compliant job look like a gap.
             *
             * The one exception is deliberate: when the office changes the rule,
             * `accountService.setRiskAssessmentRequired` carries it onto the
             * account's OPEN jobs and notes it on each one's timeline. Finished
             * jobs keep the rule they were done under.
             */
            riskAssessmentRequired: account.riskAssessmentRequired,
          })
          .then(async (job) => {
            // Remembered so `compensate` can find the job if the event write below
            // fails on a deployment with no transactions.
            createdId = job.id;

            /*
             * The quote is PERSISTED as the job's own charge lines.
             *
             * Not recomputed at invoice time: rates are effective-dated (M6.2), so
             * a re-quote months later would silently re-price history the first
             * time somebody edits a rate card — and the invoice has to reproduce
             * what the customer was quoted, to the cent (Risk 1). Storing them
             * here makes the job the single source of truth and the invoice a
             * straight copy of it.
             */
            await writeQuotedCharges(
              job.id,
              quote.lines.map((line) => ({
                code: line.code,
                description: line.description,
                quantity: line.quantity,
                unitRate: line.unitRate,
                amount: line.amount,
              })),
            );

            await jobRepository.appendEvent({
              jobId: job.id,
              label: 'Job created',
              actor: caller.name,
              status: 'booked',
              detail: CREATED_DETAIL[bookedVia],
            });

            return job;
          }),
      {
        label: 'create-job',
        compensate: async () => {
          if (createdId === null) return;
          log.warn({ jobNumber, jobId: createdId }, 'removing a half-created job');
          await jobRepository.deleteCascade(createdId);
        },
      },
    );

    // Out of area (Matt, 16 Nov) — never able to fail the booking.
    await chargeOutOfArea(created.id, location, caller.name);

    /*
     * M8.1 — the site contact is told it is coming.
     *
     * ⚠️ AFTER the transaction, and unable to throw. The
     * booking is the durable act; a message is not worth losing it for. The job
     * is re-read rather than assembled from `created` because a notice needs
     * the site contact, which the grid row does not carry.
     */
    const forNotice = await jobRepository.findById(created.id, {
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
    if (forNotice) await jobNotices.booked(forNotice);

    log.info(
      { jobId: created.id, jobNumber, accountId: account.id, zone: place.zoneLabel },
      'job created',
    );

    return created;
  },

  /**
   * M2.4 — cancel with a STRUCTURED reason, never free text.
   *
   * A reason people pick from a list can be counted; a reason people type
   * cannot. "How many jobs did we lose to access problems last quarter" is a
   * question the office should be able to answer without reading notes.
   */
  async cancel(id: string, reason: ExceptionReason, note: string, caller: Caller): Promise<void> {
    const job = await jobRepository.findSummary(id, scopeFor(caller));
    if (!job) throw AppError.notFound('No such job');

    assertMayChange(caller);

    if (job.status === 'cancelled') {
      // Idempotent-looking but refused: a second cancel would overwrite the
      // first one's reason, and the first one is the true one.
      throw AppError.conflict('That job is already cancelled');
    }

    if (!isCancellable(job.status)) {
      throw AppError.conflict(
        'A job that has been completed cannot be cancelled — the collection already happened',
      );
    }

    /*
     * The status is re-checked inside the write. Between the read above and
     * here, a driver could have completed the job on their phone; the update
     * matches nothing and we say so rather than silently cancelling finished
     * work.
     */
    const changed = await jobRepository.cancel(id, reason, note.trim() || null, [
      ...CANCELLABLE_FROM,
    ]);

    if (!changed) {
      throw AppError.conflict('That job changed while you were looking at it — reload and retry');
    }

    await jobRepository.appendEvent({
      jobId: id,
      label: 'Job cancelled',
      actor: caller.name,
      status: 'cancelled',
      detail: note.trim() || null,
    });

    /*
     * M2.4 — tell the people still expecting it.
     *
     * The site contact holds a "pickup booked" message and keeps the pile back
     * for a truck that is never coming. The driver, when it is on their run:
     * a cancelled stop stays on the sheet, marked cancelled — which a driver
     * already on the road only sees if they happen to open it.
     *
     * The same for every canceller: the office, a portal change request the
     * office agreed to, and a builder's own call-up email.
     *
     * ⚠️ After the write and unable to throw: the cancel is the durable act.
     */
    await jobNotices.cancelled(id);

    const allocation = await jobRepository.allocationOf(id);
    if (allocation?.driverId) {
      await driverNotices.jobCancelled({
        driverId: allocation.driverId,
        jobId: id,
        jobNumber: job.jobNumber,
        siteName: job.siteName,
        runDate: allocation.runDate,
      });
    }

    // A cancelled stop is a finished one: it may have been the run's last.
    if (allocation) await runRepository.closeIfFinished(allocation.runId);

    log.info({ jobId: id, jobNumber: job.jobNumber, reason }, 'job cancelled');
  },

  /** M2.4a — a new ready date restarts the SLA clock from the customer's date. */
  async reschedule(id: string, readyDate: string, caller: Caller): Promise<void> {
    const job = await jobRepository.findSummary(id, scopeFor(caller));
    if (!job) throw AppError.notFound('No such job');

    assertMayChange(caller);

    if (!isCancellable(job.status)) {
      throw AppError.conflict('That job is finished, so there is nothing left to reschedule');
    }

    assertPlausibleReadyDate(readyDate);

    const targetDate = addBusinessDays(readyDate, await settingsRepository.slaBusinessDays());

    const previous = await jobRepository.reschedule(id, readyDate, targetDate);
    if (!previous) throw AppError.notFound('No such job');

    await jobRepository.appendEvent({
      jobId: id,
      label: 'Ready date changed',
      actor: caller.name,
      status: null,
      detail: `Moved to ${readyDate}`,
    });

    /*
     * A rescheduled job always comes off its run (Matt, 21 Oct): *"if a job is
     * on a run and it gets rescheduled, it needs to obviously automatically be
     * removed from the run… And the allocator needs an alert."* Any date change
     * — earlier or later — because the allocator aims for 8 to 10 jobs a run
     * and has to know to fill the gap. The job goes back to the jobs still to
     * plan, the driver is texted, and the planners get a bell alert.
     */
    const allocation = await jobRepository.allocationOf(id);

    if (allocation && previous.readyDate !== readyDate) {
      const released = await jobRepository.releaseFromRun(id, allocation.runId);

      if (released) {
        const stopsLeft = await jobRepository.countStopsOnRun(allocation.runId);

        await jobRepository.appendEvent({
          jobId: id,
          label: 'Taken off run',
          actor: caller.name,
          status: 'booked',
          detail: `${allocation.runName} on ${allocation.runDate} — the ready date moved to ${readyDate}`,
        });

        if (allocation.driverId) {
          await driverNotices.jobMoved({
            driverId: allocation.driverId,
            jobId: id,
            jobNumber: job.jobNumber,
            siteName: job.siteName,
            runDate: allocation.runDate,
            newReadyDate: readyDate,
          });
        }

        await notificationService.notifyOffice({
          audience: 'planning',
          category: 'exception',
          severity: 'action',
          title: `Job #${String(job.jobNumber)} rescheduled — taken off ${allocation.runName}`,
          body:
            `${job.siteName} was rescheduled to ${formatDay(readyDate)}, so it came off the ` +
            `${formatDay(allocation.runDate)} run` +
            (allocation.driverId ? ' and the driver was texted.' : '.') +
            ` ${allocation.runName} now has ${String(stopsLeft)} ` +
            `${stopsLeft === 1 ? 'stop' : 'stops'}. The job is back with the jobs to plan.`,
          href: '/admin/dispatch',
          // Keyed on the new date too: a second move of the same job is news.
          subjectKey: `job-off-run:${id}:${allocation.runId}:${readyDate}`,
          jobId: id,
          jobNumber: job.jobNumber,
          // Whoever moved it knows; the rest of the planners need telling.
          exceptUserId: caller.userId,
        });

        // The released job may have been the last one still open on the run.
        await runRepository.closeIfFinished(allocation.runId);

        log.info(
          { jobId: id, jobNumber: job.jobNumber, runId: allocation.runId, readyDate },
          'job taken off its run after a date change',
        );
      }
    }

    // And the customer: the site contact holds a message with the old date.
    await jobNotices.moved(id);

    log.info({ jobId: id, jobNumber: job.jobNumber, readyDate, targetDate }, 'job rescheduled');
  },

  /**
   * "Unarrive", from the office job page — see `clearArrival`.
   *
   * Office roles only: the router already refuses customers, and this says so
   * again for any other caller.
   */
  async unarrive(id: string, caller: Caller): Promise<void> {
    if (!caller.roles.some((role) => OFFICE_ROLES.has(role))) {
      throw AppError.forbidden('Only the office or the driver can unarrive a job');
    }
    await this.clearArrival(id, { userId: caller.userId, name: caller.name }, 'office');
  },

  /**
   * Undo an arrival — Matt, 21 Oct: *"sometimes the driver will arrive to a job
   * and say that he's arrived and then decide afterwards that he can't do the
   * job… we're not going to charge a futile. We just need to unarrive… just to
   * stop that timer."*
   *
   * The arrival time and the on-site clock are cleared, nothing is charged, the
   * job comes off its run back to "to place", the timeline says who did it,
   * and the allocator gets a bell alert so the run can be refilled.
   *
   * ⚠️ Only an ARRIVED job. The release is filtered on that status, so two
   * taps, or the office and the driver at once, unarrive it exactly once.
   */
  async clearArrival(
    id: string,
    actor: { userId: string; name: string },
    from: 'office' | 'driver',
  ): Promise<void> {
    const job = await jobRepository.findSummary(id, {
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
    if (!job) throw AppError.notFound('No such job');

    const allocation = await jobRepository.allocationOf(id);

    if (job.status !== 'arrived' || !allocation) {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} is not marked arrived, so there is no arrival to undo`,
      );
    }

    const released = await jobRepository.releaseFromRun(id, allocation.runId, ['arrived']);
    if (!released) {
      throw AppError.conflict('That job changed while you were looking at it — reload and retry');
    }

    // Written straight after the release: a phone replaying this action finds
    // the job off its run and reads this event as "already done".
    await jobRepository.appendEvent({
      jobId: id,
      label: 'Unarrived',
      actor: actor.name,
      status: 'booked',
      detail:
        `Arrival cleared ${from === 'driver' ? 'from the driver app' : 'by the office'} — no charge. ` +
        `Taken off ${allocation.runName}; back with the jobs to place.`,
    });

    const stopsLeft = await jobRepository.countStopsOnRun(allocation.runId);

    await notificationService.notifyOffice({
      audience: 'planning',
      category: 'exception',
      severity: 'action',
      title: `Job #${String(job.jobNumber)} unarrived — taken off ${allocation.runName}`,
      body:
        `${actor.name} cleared the arrival at ${job.siteName}. No charge. ` +
        `${allocation.runName} now has ${String(stopsLeft)} ${stopsLeft === 1 ? 'stop' : 'stops'}; ` +
        'the job is back with the jobs to place.',
      href: '/admin/dispatch',
      subjectKey: `job-unarrived:${id}:${allocation.runId}:${String(Date.now())}`,
      jobId: id,
      jobNumber: job.jobNumber,
      exceptUserId: actor.userId,
    });

    // Every other stop on the run may already be finished.
    await runRepository.closeIfFinished(allocation.runId);

    log.info(
      { jobId: id, jobNumber: job.jobNumber, runId: allocation.runId, from, by: actor.name },
      'job unarrived and taken off its run',
    );
  },

  /**
   * M2.11 / M8.6 — post to one of the job's three threads.
   *
   * ── Why a driver comment can be refused ───────────────────────────────────
   * M8.6's shape is *"between the office and the driver"*, singular: the driver
   * in question is the one allocated to this job. On an unallocated job there is
   * no such person, so there is nobody for the message to reach — and silently
   * accepting it would put a message in a thread that never gets delivered,
   * which is worse than refusing to send it.
   */
  async addComment(jobId: string, draft: JobCommentDraft, caller: Caller): Promise<JobComment> {
    const job = await jobRepository.findSummary(jobId, scopeFor(caller));
    if (!job) throw AppError.notFound('No such job');

    if (isCustomer(caller) && draft.visibility !== 'customer') {
      // A customer writing into the internal or driver thread would be posting
      // somewhere they cannot read back — and the internal thread is the one
      // place the office talks about the customer.
      throw AppError.forbidden('You can only post to the thread you can see');
    }

    if (draft.visibility === 'driver' && job.driverId === null) {
      throw AppError.conflict('This job has no allocated driver, so there is nobody to send it to');
    }

    const now = new Date();
    const fromCustomer = isCustomer(caller);

    const comment = await jobRepository.addComment({
      jobId,
      body: draft.body.trim(),
      author: caller.name,
      authorId: caller.userId,
      visibility: draft.visibility,
      // A driver comment pushes to their app (M4.11 · F45). Internal and
      // customer comments are not pushed, so they carry no delivery state —
      // null rather than a timestamp that would imply one.
      deliveredAt: draft.visibility === 'driver' ? now : null,
      fromDriver: false,
      fromCustomer,
    });

    /*
     * The customer thread is a conversation, so each side is told when the
     * other writes — in the bell and by email (see `jobNotices.messagePosted`).
     * Without this an office message sat on a pickup page the customer had no
     * reason to open, and a reply would have sat unread in the console.
     * Internal and driver comments raise nothing here: the internal thread has
     * no reader to tell, and the driver's arrives on their phone.
     */
    if (draft.visibility === 'customer') {
      await jobNotices.messagePosted({
        commentId: comment.id,
        jobId,
        jobNumber: job.jobNumber,
        siteName: job.siteName,
        accountId: job.accountId,
        accountName: job.accountName,
        bookedByUserId: job.bookedByUserId,
        author: caller.name,
        body: comment.body,
        fromCustomer,
      });
    }

    return comment;
  },

  /**
   * Add a configured extra to a job (M6.5).
   *
   * ── The gap this closes ───────────────────────────────────────────────────
   * Charges reached a job only through something a driver did or the system
   * derived. Everything on the additional-services price list that the office
   * decides — an out-of-area fee, a fuel levy on a one-off — had a price and no
   * way of ever being applied. The settings dialog promised otherwise.
   *
   * ── Why the office cannot name its own amount ─────────────────────────────
   * The draft carries a CODE and a quantity, never a figure. The price comes
   * from the configured service, exactly as it does for a driver-raised one, so
   * the same charge costs the same whoever adds it and changing it stays one
   * edit on one screen. A free-typed amount here would be a second, invisible
   * price list.
   *
   * ── Onto the invoice, there and then (30 Nov live check) ──────────────────
   * A charge that needs no approval, on a finished job with an invoice, is
   * billed at once — the billing an approval runs, so it joins the unsent
   * invoice, or the additional-charges one once the first has gone out. It
   * used to sit on the job only: the job page showed the higher total and the
   * customer could be sent the invoice without it. If it cannot be billed it is
   * taken off again and the office is told why. One that needs approval is
   * billed when it is approved, as before.
   */
  async addCharge(jobId: string, draft: JobChargeDraft, caller: Caller): Promise<JobChargeAdded> {
    /*
     * ⚠️ Office only, and deliberately not `scopeFor(caller)`. A customer
     * administrator can read their own job; letting them add a billable line to
     * it would let them invoice themselves.
     */
    if (isCustomer(caller)) throw AppError.forbidden('Your role does not allow that');

    // Unscoped: the only callers that reach here are office roles, which the
    // guard above has already established.
    const job = await jobRepository.findSummary(jobId, scopeFor(caller));
    if (!job) throw AppError.notFound('No such job');

    if (job.status === 'cancelled') {
      throw AppError.conflict('This job was cancelled, so nothing can be billed against it');
    }

    /*
     * Only a type on the Settings list, switched on, and one the office adds
     * by hand (27 Nov). The screen offers no other — but a charge is money, so
     * the API refuses the rest itself rather than trusting the dropdown.
     */
    const type = await settingsRepository.findAdditionalService(draft.code);
    if (!type) {
      throw AppError.validation('That charge is not on the list', [
        { path: 'code', message: 'Choose a charge from the list — reload if it is not there' },
      ]);
    }
    if (!type.active) {
      throw AppError.conflict(
        `${type.label} is switched off, so it can't be added. Switch it on in Settings → Pricing → Additional charges.`,
      );
    }
    if (!type.addable) {
      throw AppError.validation(`${type.label} can't be added by hand`, [
        { path: 'code', message: type.systemNote ?? 'The system adds this charge itself' },
      ]);
    }

    /*
     * A percentage service is a proportion OF THE JOB, so it needs the job's
     * own ex-GST total to apply to. A fixed one ignores it.
     */
    const priced = await pricingService.priceAdditionalService(draft.code, {
      quantity: draft.quantity,
      baseAmount: job.totalExGst,
      // This customer's own price where their card has one (Matt, 16 Nov).
      jobId,
    });

    /*
     * The unit rate is what one of them costs, so the invoice line can read
     * "2 × $30.00 = $60.00" — Matt's own example. Derived by division rather
     * than read from the service, because a percentage charge has no unit price
     * of its own and would otherwise print its percentage as a dollar figure.
     */
    const unitCents = Math.round(moneyToCents(priced.amountExGst) / draft.quantity);

    // Read before anything is written: a job whose invoices have all gone out is refused.
    const invoices = priced.requiresApproval
      ? null
      : await invoicesToBillAddedCharge(job, priced.label);

    const chargeId = await jobRepository.addOfficeCharge({
      jobId,
      code: draft.code,
      description: priced.label,
      quantity: draft.quantity,
      unitRate: centsToMoney(unitCents),
      amount: priced.amountExGst,
      /*
       * ⚠️ The configured `requiresApproval` decides this, NOT the fact that the
       * office added it. A contamination charge is approved before it can be
       * invoiced whoever raised it — that rule is about the money, not about who
       * typed it — and an office user approving their own charge in one click
       * would be the same person on both sides of the decision.
       */
      approvalState: priced.requiresApproval ? 'pending' : 'not-required',
      raisedBy: caller.name,
      note: draft.note?.trim() === '' ? null : (draft.note ?? null),
    });

    log.info(
      { jobId, chargeId, code: draft.code, amount: priced.amountExGst, by: caller.name },
      'office charge added to job',
    );

    const billedOn = invoices
      ? await billAddedCharge(
          job,
          invoices,
          chargeId,
          {
            description: priced.label,
            figures: {
              quantity: draft.quantity,
              unitRate: centsToMoney(unitCents),
              amount: priced.amountExGst,
            },
            reason: draft.note?.trim() ? draft.note.trim() : 'Added on the job page',
          },
          caller,
        )
      : null;

    const charge = (await jobRepository.findCharge(chargeId)) ?? null;
    if (!charge) throw new Error('charge vanished immediately after it was created');
    return {
      ...charge,
      onInvoice: billedOn
        ? { id: billedOn.id, label: billedOn.label, sent: false }
        : charge.onInvoice,
      billedOn,
    };
  },

  /**
   * A charge's new quantity, from the job card (Matt, 27 Nov: "if I
   * accidentally put in two and I meant to put in three, I can't edit it").
   * A percentage charge has no quantity: leaving it out re-works it from the
   * job's price instead.
   *
   * ── The rules, all in `chargeChangeRule` ──────────────────────────────────
   * Not on a sent invoice; not a rate-card line (Set m² / Set kg / Change
   * quantity own those); not a driver's charge still waiting in Approvals.
   *
   * ── An unsent invoice changes with it ─────────────────────────────────────
   * The charge is re-priced first and the invoice rebuilt from the job — the
   * same order the invoice's own line edit uses (16 Nov), so the job, the
   * invoice and its PDF say one thing. If the invoice cannot be brought up to
   * date the charge is put back: never the job saying one figure and the
   * invoice another.
   */
  async changeCharge(
    jobId: string,
    chargeId: string,
    input: JobChargeChange,
    caller: Caller,
  ): Promise<JobChargeChangeResult> {
    assertChargeEditor(caller);
    const { job, charge, invoice, rule } = await chargeUnderChange(jobId, chargeId);
    if (rule.edit === null) {
      throw AppError.conflict(rule.note ?? 'This charge can’t be changed here');
    }
    assertAsSeen(charge, input.was);

    const before = figuresOf(charge);
    let after: ChargeFigures;
    if (rule.edit === 'quantity') {
      const quantity = input.quantity;
      if (quantity === undefined) {
        throw AppError.validation('Enter the new quantity', [
          { path: 'quantity', message: 'Enter the new quantity' },
        ]);
      }
      const problem = chargeQuantityProblem(charge.code, quantity);
      if (problem) throw AppError.validation(problem, [{ path: 'quantity', message: problem }]);
      if (quantity === charge.quantity) {
        throw AppError.validation('Nothing has changed', [
          {
            path: 'quantity',
            message: `It is already ${quantity.toLocaleString('en-AU')} — change the number, or cancel`,
          },
        ]);
      }
      after = {
        quantity,
        // Its own rate — what it was added at, not today's price list.
        unitRate: charge.unitRate,
        amount: centsToMoney(applyRate(charge.unitRate, quantity)),
      };
    } else {
      // A share of the job's price, on this customer's card where it has its own %.
      const priced = await pricingService
        .priceAdditionalService(charge.code, { baseAmount: job.totalExGst, jobId })
        .catch((error: unknown) => {
          if (error instanceof AppError && error.status === 404) {
            throw AppError.conflict(
              `${charge.description} is no longer on the price list, so it can’t be recalculated — remove it instead`,
            );
          }
          throw error;
        });
      after = { quantity: 1, unitRate: priced.amountExGst, amount: priced.amountExGst };
      /*
       * A 409, not a 422: nothing typed is wrong — the charge is already what
       * it would become, and the console shows a conflict's own words (QA, 27 Nov:
       * as a 422 with no field it read "Some details need correcting").
       */
      if (charge.quantity === 1 && moneyToCents(after.amount) === moneyToCents(before.amount)) {
        throw AppError.conflict(
          `Already up to date — ${dollars(after.amount)} on the job’s price of ${dollars(job.totalExGst)} ex GST`,
        );
      }
    }

    const seen = {
      quantity: charge.quantity,
      amount: charge.amount,
      approvalState: charge.approvalState,
    };
    if (!(await jobRepository.repriceChargeIf(jobId, chargeId, seen, after))) {
      throw await movedMeanwhile(jobId, chargeId);
    }

    if (invoice) {
      try {
        await rebillChargeInvoice(job, invoice);
      } catch (error) {
        // Put it back as it was, and the invoice with it.
        await jobRepository.repriceChargeIf(
          jobId,
          chargeId,
          { quantity: after.quantity, amount: after.amount, approvalState: charge.approvalState },
          before,
        );
        await invoiceService.billApprovedCharges([jobId]);
        throw error;
      }
      await recordOnInvoice(invoice, jobId, caller, {
        action: 'line-changed',
        description: charge.description,
        before,
        after,
        reason: input.reason,
      });
    }

    await noteOnTimeline(jobId, caller, {
      label: CHARGE_CHANGE_LABELS.changed,
      detail:
        `${charge.description}: ${figuresText(before)} → ${figuresText(after)}.` +
        (invoice ? ` Invoice ${invoice.rule.label} updated to match.` : '') +
        ` Why: ${input.reason}`,
    });
    log.info(
      {
        jobId,
        chargeId,
        code: charge.code,
        before,
        after,
        invoice: invoice?.rule.label,
        by: caller.name,
      },
      'charge changed on the job card',
    );

    return {
      jobNumber: job.jobNumber,
      description: charge.description,
      before,
      after,
      invoiceLabel: invoice?.rule.label ?? null,
    };
  },

  /**
   * Take a charge off a job (Matt, 27 Nov: "If I need to delete the charge,
   * I can't delete it"). The same rules as a change, and the last line on an
   * unsent invoice stays — a draft for nothing is not an invoice.
   */
  async removeCharge(
    jobId: string,
    chargeId: string,
    input: JobChargeRemove,
    caller: Caller,
  ): Promise<JobChargeChangeResult> {
    assertChargeEditor(caller);
    const { job, charge, invoice, rule } = await chargeUnderChange(jobId, chargeId);
    if (!rule.remove) {
      throw AppError.conflict(rule.note ?? 'This charge can’t be removed here');
    }
    assertAsSeen(charge, input.was);

    const removed = await jobRepository.deleteChargeIf(jobId, chargeId, {
      quantity: charge.quantity,
      amount: charge.amount,
      approvalState: charge.approvalState,
    });
    if (!removed) throw await movedMeanwhile(jobId, chargeId);

    const before = figuresOf(charge);
    if (invoice) {
      try {
        await rebillChargeInvoice(job, invoice);
      } catch (error) {
        // Exactly as it was — same id, same approval record — and the invoice with it.
        await jobRepository.restoreCharge(removed);
        await invoiceService.billApprovedCharges([jobId]);
        throw error;
      }
      await recordOnInvoice(invoice, jobId, caller, {
        action: 'line-removed',
        description: charge.description,
        before,
        after: null,
        reason: input.reason,
      });
    }

    await noteOnTimeline(jobId, caller, {
      label: CHARGE_CHANGE_LABELS.removed,
      detail:
        `${charge.description} (${figuresText(before)}) taken off.` +
        (invoice ? ` Invoice ${invoice.rule.label} updated to match.` : '') +
        ` Why: ${input.reason}`,
    });
    log.info(
      { jobId, chargeId, code: charge.code, before, invoice: invoice?.rule.label, by: caller.name },
      'charge removed on the job card',
    );

    return {
      jobNumber: job.jobNumber,
      description: charge.description,
      before,
      after: null,
      invoiceLabel: invoice?.rule.label ?? null,
    };
  },
};

/* ── Changing a charge on the job card (Matt, 27 Nov) ─────────────────────── */

type ChargeFigures = { quantity: number; unitRate: Money; amount: Money };

const UNSCOPED: JobScope = { accountId: null, bookedByUserId: null, driverId: null };

/** A sent invoice's date, as the office reads it. */
const SENT_ON = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Australia/Sydney',
});

/** An invoice a charge is on: the stored facts, and what the rule needs of them. */
interface ChargeInvoiceView {
  raw: ChargeInvoice;
  rule: ChargeInvoiceForRule;
}

function assertChargeEditor(caller: Caller): void {
  if (!seesPricing(caller)) {
    throw AppError.forbidden(
      'Only super-admin, operations or office staff can change a job’s charges',
    );
  }
}

/** "$1,234.50" — an amount as the office reads it. */
function dollars(value: Money): string {
  return `$${Number(value).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "2 × $30.00 = $60.00" — a rate keeps its four places when it has them. */
function figuresText(figures: { quantity: number; unitRate: Money; amount: Money }): string {
  const rate = Number(figures.unitRate);
  const shownRate = Number.isInteger(Math.round(rate * 10_000) / 100)
    ? dollars(figures.unitRate)
    : `$${String(rate)}`;
  return `${figures.quantity.toLocaleString('en-AU')} × ${shownRate} = ${dollars(figures.amount)}`;
}

function figuresOf(charge: ChargeForChange): ChargeFigures {
  return { quantity: charge.quantity, unitRate: charge.unitRate, amount: charge.amount };
}

/** The codes that are a percentage on the price list. */
async function percentageCodes(): Promise<Set<string>> {
  const index = await settingsRepository.additionalServiceIndex();
  return new Set(
    [...index].filter(([, service]) => service.kind === 'percentage').map(([code]) => code),
  );
}

/**
 * The invoice each charge is on, named as the customer's PDF names it
 * ("PGE-104103"), and whether it has gone out — sent, or already in Xero.
 */
async function invoicesForCharges(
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

/** The job read, with each charge's invoice and what may be done to it. */
async function withChargeChanges(job: Job): Promise<Job> {
  if (job.charges.length === 0) return job;

  const [stored, invoices, percentages, typed] = await Promise.all([
    jobRepository.chargesOfJob(job.id),
    invoicesForCharges(job.charges.map((charge) => charge.id)),
    percentageCodes(),
    typedJobInvoice(job.id),
  ]);
  const byId = new Map(stored.map((charge) => [charge.id, charge]));

  return {
    ...job,
    charges: job.charges.map((charge): JobCharge => {
      const invoice = invoices.get(charge.id) ?? null;
      const own = byId.get(charge.id);
      const changes: ChargeChangeRule = own
        ? chargeChangeRule(own, {
            jobStatus: job.status,
            percentage: percentages.has(charge.code),
            invoice: invoice?.rule ?? null,
            typedJobInvoice: typed,
          })
        : { edit: null, remove: false, note: null };
      return {
        ...charge,
        onInvoice: invoice
          ? { id: invoice.raw.invoiceId, label: invoice.rule.label, sent: invoice.rule.sent }
          : null,
        changes,
      };
    }),
  };
}

/** The job, the charge, its invoice and the rule — or the 404 that fits. */
async function chargeUnderChange(
  jobId: string,
  chargeId: string,
): Promise<{
  job: NonNullable<Awaited<ReturnType<typeof jobRepository.findSummary>>>;
  charge: ChargeForChange;
  invoice: ChargeInvoiceView | null;
  rule: ChargeChangeRule;
}> {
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

/**
 * The charge must still read as the person saw it. Somebody else's change in
 * the meantime is not written over — they are told what it is now.
 */
function assertAsSeen(charge: ChargeForChange, was: { quantity: number; amount: Money }): void {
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
async function movedMeanwhile(jobId: string, chargeId: string): Promise<AppError> {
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

/**
 * Brings the unsent invoice a changed charge is on up to date — the billing an
 * approval runs. Throws when that invoice was not rebuilt (sent in the
 * meantime, or billing refused), so the caller puts the charge back.
 */
async function rebillChargeInvoice(
  job: { id: string; jobNumber: number },
  invoice: ChargeInvoiceView,
): Promise<void> {
  const billing = await invoiceService.billApprovedCharges([job.id]);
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

/* ── A charge added on the job page, billed at once (30 Nov live check) ─────── */

/**
 * The job's invoices, when a charge the office adds on the job page is billed
 * there and then: a finished job whose invoices are built from its charges.
 *
 * Null leaves it as before — billed with the job when it is invoiced: not
 * finished yet, no invoice yet, a futile job (billed its fee only; an extra
 * for it is added on its invoice), or an invoice typed in by hand, which is
 * never rebuilt (`assertBuiltFromCharges`).
 *
 * Refuses outright when the job's invoices have all gone out: billing would
 * have nowhere to put it, and a charge no invoice will ever carry is the money
 * this check found going missing.
 */
async function invoicesToBillAddedCharge(
  job: { id: string; jobNumber: number; status: JobStatus },
  description: string,
): Promise<JobInvoiceRow[] | null> {
  if (!isFinished(job.status)) return null;
  const invoices = await invoiceRepository.forJob(job.id);
  if (invoices.length === 0) return null;
  if (invoices.some((invoice) => invoice.lines.some((line) => line.sourceChargeId === null))) {
    return null;
  }

  // `billJob`'s rule: after the first invoice, an extra rides on the additional-charges one.
  const goneOut = (kind: JobInvoiceRow['kind']): boolean =>
    invoices.some((invoice) => invoice.kind === kind && !UNSENT_STATUSES.includes(invoice.status));
  if (goneOut('base') && goneOut('additional-charges')) {
    throw AppError.conflict(
      `Job #${String(job.jobNumber)}’s invoices have all been sent, so there is no invoice left to put ${description} on — nothing was added. Bill it in Xero instead.`,
    );
  }
  return invoices;
}

/**
 * Puts a charge just added on the job page onto the job's invoice — the
 * billing an approval runs. It joins the unsent invoice; once the first
 * invoice has gone out it goes on the additional-charges one, a new one if
 * need be (`billJob`). Says where it went.
 *
 * If it lands on no invoice — billing refused it, or could not finish — the
 * charge is taken off again and the invoice put back, and the office is told
 * why: never the job saying one figure and its invoice another.
 */
async function billAddedCharge(
  job: { id: string; jobNumber: number },
  before: readonly JobInvoiceRow[],
  chargeId: string,
  added: { description: string; figures: ChargeFigures; reason: string },
  caller: Caller,
): Promise<NonNullable<JobChargeAdded['billedOn']>> {
  const billing = await invoiceService.billApprovedCharges([job.id]);
  const invoice = (await invoicesForCharges([chargeId])).get(chargeId) ?? null;

  if (!invoice) {
    await jobRepository.deleteChargeIf(job.id, chargeId, {
      quantity: added.figures.quantity,
      amount: added.figures.amount,
      approvalState: 'not-required',
    });
    await invoiceService.billApprovedCharges([job.id]);
    const reason = billing.notInvoiced.find((entry) => entry.jobNumber === job.jobNumber)?.reason;
    log.warn(
      { jobId: job.id, chargeId, reason, by: caller.name },
      'office charge could not be billed, so it was taken off again',
    );
    throw AppError.conflict(
      `${added.description} was not added, so nothing was changed — ${
        reason ??
        `job #${String(job.jobNumber)}’s invoice could not be brought up to date. Reload the job and try again.`
      }`,
    );
  }

  const raised = billing.invoices.find(
    (entry) => entry.invoiceNumber === invoice.raw.invoiceNumber,
  );
  const kind =
    raised?.kind ??
    before.find((row) => row.invoiceNumber === invoice.raw.invoiceNumber)?.kind ??
    'base';

  await recordOnInvoice(invoice, job.id, caller, {
    action: 'charge-added',
    description: added.description,
    before: null,
    after: added.figures,
    reason: added.reason,
  });
  log.info(
    {
      jobId: job.id,
      chargeId,
      invoice: invoice.rule.label,
      kind,
      created: raised?.change === 'created',
      by: caller.name,
    },
    'office charge billed onto the job’s invoice',
  );

  return {
    id: invoice.raw.invoiceId,
    label: invoice.rule.label,
    kind,
    created: raised?.change === 'created',
    awaitingPo: invoice.raw.status === 'awaiting-po',
  };
}

/* ── The billed kg of a per-kg job (27 Nov) ──────────────────────────────── */

/** What `applyBilledWeight` did. */
export type BilledWeightOutcome =
  | {
      kind: 'updated';
      jobNumber: number;
      from: number | null;
      to: number;
      source: BilledWeightSource;
    }
  | { kind: 'unchanged'; jobNumber: number }
  /** An automatic figure met a Set kg — the office's figure stands. */
  | { kind: 'kept-office'; jobNumber: number; officeKg: number | null }
  /** The invoice billing it has gone — its kg is locked. */
  | { kind: 'sent'; jobNumber: number; billedKg: number | null; invoiceLabel: string }
  | { kind: 'skipped'; jobNumber: number | null; reason: string };

/** The job's kg line, and the invoice it is on (if any). */
async function weightChargeInvoice(
  jobId: string,
): Promise<{ charge: ChargeForChange | null; invoice: ChargeInvoiceView | null }> {
  const charges = await jobRepository.chargesWithCodes(jobId, ['weight-charge']);
  // The quoted line — a quote writes one, as `system`.
  const charge = charges.find((row) => row.source === 'system') ?? charges[0] ?? null;
  if (!charge) return { charge: null, invoice: null };
  const invoice = (await invoicesForCharges([charge.id])).get(charge.id) ?? null;
  return { charge, invoice };
}

/**
 * Re-prices a job for a new billed kg. On no invoice: the whole quote, on the
 * card that priced it. On an unsent invoice: the kg line at its OWN rate, the
 * job's price and percentage charges with it, then the invoice — and if the
 * invoice cannot be rebuilt, all of it is put back.
 */
async function repriceForWeight(
  job: { id: string; jobNumber: number; invoiced: boolean },
  kg: number,
  weight: { charge: ChargeForChange | null; invoice: ChargeInvoiceView | null },
  actor: string,
  reason: string,
): Promise<void> {
  if (!job.invoiced) {
    const state = await areaStateOf(job.id);
    const summary = await jobRepository.findSummary(job.id, UNSCOPED);
    const rateCardId =
      state?.rateCardId ??
      (summary
        ? ((await accountRepository.findById(summary.accountId, { accountId: null }))?.rateCardId ??
          null)
        : null);
    if (rateCardId === null) return;
    const repriced = await jobService.reprice(job.id, rateCardId, { actor, reason });
    if (repriced === null) {
      throw AppError.conflict(
        `Job #${String(job.jobNumber)} was invoiced a moment ago — reload it and set the kg again`,
      );
    }
    return;
  }

  const { charge, invoice } = weight;
  if (!charge || !invoice) {
    throw AppError.conflict(
      `Job #${String(job.jobNumber)}'s invoice has no kg line to change — reload the job`,
    );
  }

  const before = figuresOf(charge);
  const after: ChargeFigures = {
    quantity: kg,
    // Its own rate: a price the office changed on the invoice stands.
    unitRate: charge.unitRate,
    amount: centsToMoney(applyRate(charge.unitRate, kg)),
  };
  const seen = { quantity: charge.quantity, amount: charge.amount, approvalState: charge.approvalState };
  if (!(await jobRepository.repriceChargeIf(job.id, charge.id, seen, after))) {
    throw await movedMeanwhile(job.id, charge.id);
  }
  const delta = moneyToCents(after.amount) - moneyToCents(before.amount);
  const price = await shiftQuotedTotals(job.id, delta);
  if (price !== null) await reworkPercentageCharges(job.id, price, actor);

  try {
    await rebillChargeInvoice(job, invoice);
  } catch (error) {
    await jobRepository.repriceChargeIf(
      job.id,
      charge.id,
      { quantity: after.quantity, amount: after.amount, approvalState: charge.approvalState },
      before,
    );
    const restored = await shiftQuotedTotals(job.id, -delta);
    if (restored !== null) await reworkPercentageCharges(job.id, restored, actor);
    await invoiceService.billApprovedCharges([job.id]);
    throw error;
  }
}

/** One bell per job per docket — what the weighbridge did to its kg. Never throws. */
async function weighbridgeBell(
  stop: { jobId: string; jobNumber: number },
  at: Date,
  message: { title: string; body: string },
): Promise<void> {
  try {
    await notificationService.notifyOffice({
      category: 'invoice',
      severity: 'action',
      title: message.title,
      body: message.body,
      href: `/admin/jobs/${stop.jobId}`,
      subjectKey: `weighbridge-kg:${stop.jobId}:${String(at.getTime())}`,
      jobId: stop.jobId,
      jobNumber: stop.jobNumber,
    });
  } catch (error) {
    log.error({ err: error, jobId: stop.jobId }, 'could not ring the weighbridge kg bell');
  }
}

/**
 * Whether Set kg may change the job's kg now: the repository answers "on no
 * invoice"; this widens it to "on an unsent one", which needs the invoices.
 */
async function withWeightBilling(job: Job): Promise<Job> {
  const billing = job.weightBilling;
  if (!billing || billing.editable || job.status === 'cancelled') return job;
  const { invoice } = await weightChargeInvoice(job.id);
  return {
    ...job,
    weightBilling: { ...billing, editable: invoice !== null && !invoice.rule.sent },
  };
}

/** The change on the invoice's own trail — its "Changes" list. Never undoes the change. */
async function recordOnInvoice(
  invoice: ChargeInvoiceView,
  jobId: string,
  caller: Caller,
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
async function noteOnTimeline(
  jobId: string,
  caller: Caller,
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

/**
 * Re-work the job's percentage charges on its new price (27 Nov) — a fuel
 * levy of 10% was left at 10% of the OLD price after Set m². Only charges on no
 * invoice reach here: a re-price is refused once the job is invoiced.
 *
 * ⚠️ Never throws. The re-price is already written, and a levy that could not
 * be re-worked is one the office can recalculate on the job card.
 *
 * Exported for tests; `jobService.reprice` is its one caller.
 */
export async function reworkPercentageCharges(
  jobId: string,
  base: Money,
  actor: string,
): Promise<void> {
  try {
    const percentages = await percentageCodes();
    const charges = await jobRepository.chargesWithCodes(jobId, [...percentages]);
    for (const charge of charges) {
      const priced = await pricingService.priceAdditionalService(charge.code, {
        baseAmount: base,
        jobId,
      });
      if (
        charge.quantity === 1 &&
        moneyToCents(priced.amountExGst) === moneyToCents(charge.amount)
      ) {
        continue;
      }
      const after = { quantity: 1, unitRate: priced.amountExGst, amount: priced.amountExGst };
      const written = await jobRepository.repriceChargeIf(
        jobId,
        charge.id,
        { quantity: charge.quantity, amount: charge.amount, approvalState: charge.approvalState },
        after,
      );
      if (!written) continue;
      await jobRepository.appendEvent({
        jobId,
        label: CHARGE_CHANGE_LABELS.recalculated,
        actor,
        status: null,
        detail: `${charge.description}: ${dollars(charge.amount)} → ${dollars(after.amount)} — re-worked on the job’s new price of ${dollars(base)} ex GST`,
      });
    }
  } catch (error) {
    log.warn({ err: error, jobId }, 'percentage charges could not be re-worked after a re-price');
  }
}

/* ── Out of area (Matt, 16 Nov) ───────────────────────────────────────────── */

const OUT_OF_AREA_CODE = 'out-of-area';

/**
 * "If a job is out of area, the on-road distance from the edge of the nearest
 * zone needs to be calculated and added to the job at the Out of Area price
 * per km." Added at booking, at this customer's price per km (their rate
 * card's, else the standard). Says on the job's timeline what it did.
 *
 * ⚠️ Never throws: the booking is already saved, and a map lookup must not
 * cost the customer their pickup. Where the distance cannot be had, the
 * timeline says so and the office adds the charge by hand.
 */
async function chargeOutOfArea(
  jobId: string,
  point: { latitude: number; longitude: number },
  actor: string,
): Promise<void> {
  try {
    // Switched off in Settings (Matt may, 27 Nov): bookings stop adding it — no map lookup either.
    if ((await settingsRepository.findAdditionalService(OUT_OF_AREA_CODE))?.active === false) return;

    const answer = await outOfAreaFor(point);
    if (answer.kind === 'inside') return;

    if (answer.kind === 'unknown') {
      await jobRepository.appendEvent({
        jobId,
        label: 'Out of area',
        actor: 'System',
        status: null,
        detail: `Outside every zone — the nearest is ${answer.zoneLabel} — but the road distance could not be worked out. Add the Out of area charge by hand.`,
      });
      return;
    }

    const priced = await pricingService.priceAdditionalService(OUT_OF_AREA_CODE, {
      quantity: answer.km,
      jobId,
    });
    const chargeId = await jobRepository.addOfficeCharge({
      jobId,
      code: OUT_OF_AREA_CODE,
      description: `${priced.label} — ${String(answer.km)} km beyond ${answer.zoneLabel}`,
      quantity: answer.km,
      unitRate: centsToMoney(Math.round(moneyToCents(priced.amountExGst) / answer.km)),
      amount: priced.amountExGst,
      // As configured — the same rule the office's own "Add charge" follows.
      approvalState: priced.requiresApproval ? 'pending' : 'not-required',
      raisedBy: 'System',
      note: `${String(answer.km)} km by road from the edge of ${answer.zoneLabel}, one way`,
      source: 'system',
    });
    await jobRepository.appendEvent({
      jobId,
      label: 'Out of area',
      actor: 'System',
      status: null,
      detail: `${String(answer.km)} km by road beyond ${answer.zoneLabel} — ${priced.amountExGst} ex GST added`,
    });
    log.info(
      { jobId, chargeId, km: answer.km, zone: answer.zoneLabel, by: actor },
      'out-of-area charge added',
    );
  } catch (error) {
    log.warn({ err: error, jobId }, 'out-of-area charge could not be added');
  }
}

/**
 * The booking forms send this in place of a street until one is typed — the
 * office form never sent the street at all before 25 Nov. Not looked up: the
 * suburb's own pin stands in, which is what booking would use too.
 */
const ESTIMATE_PLACEHOLDER_ADDRESS = 'quote';

/** Out-of-area answers already worked out for an estimate, by suburb + street. */
const estimateAnswers = new Map<string, { at: number; answer: OutOfAreaAnswer }>();
const ESTIMATE_ANSWER_MS = 10 * 60_000;
const ESTIMATE_ANSWERS_KEPT = 300;

/** For tests: forget the estimates' remembered answers. */
export function forgetOutOfAreaEstimates(): void {
  estimateAnswers.clear();
}

/**
 * Out of area for the booking's ESTIMATE (25 Nov) — the same rule, location
 * and price per km `chargeOutOfArea` will use once the job is booked, so the
 * estimate shows the charge the job will carry.
 *
 * Asked on every change of the form, so an answer is remembered for ten
 * minutes by suburb + street: changing the m² must not cost two Google calls.
 * An `unknown` (Google did not answer) is never remembered — the next ask may.
 * With no zone pinned, nothing is looked up at all.
 *
 * ⚠️ Never throws: an estimate must not fail because of a map lookup.
 */
async function estimateOutOfArea(
  draft: JobDraft,
  place: Parameters<typeof resolveLocation>[1],
  rateCardId: string,
): Promise<
  | { kind: 'outside'; km: number; zoneLabel: string; amountExGst: string; description: string }
  | { kind: 'unknown'; zoneLabel: string }
  | null
> {
  try {
    // No zone has an area yet: nothing can be out of area, so Google is not asked.
    if (!(await settingsRepository.activeZones()).some((zone) => zone.pin !== null)) return null;
    // Switched off (27 Nov): the booking will add nothing, so the estimate shows nothing.
    if ((await settingsRepository.findAdditionalService(OUT_OF_AREA_CODE))?.active === false) {
      return null;
    }

    const typed = draft.addressLine.trim();
    const street = typed.toLowerCase() === ESTIMATE_PLACEHOLDER_ADDRESS ? '' : typed;
    const key = `${draft.placeId}|${street.toLowerCase()}`;

    const remembered = estimateAnswers.get(key);
    let answer =
      remembered && Date.now() - remembered.at < ESTIMATE_ANSWER_MS ? remembered.answer : null;
    if (!answer) {
      const location = await resolveLocation({ ...draft, addressLine: street }, place);
      answer = await outOfAreaFor(location);
      if (answer.kind !== 'unknown') {
        if (estimateAnswers.size >= ESTIMATE_ANSWERS_KEPT) estimateAnswers.clear();
        estimateAnswers.set(key, { at: Date.now(), answer });
      }
    }

    if (answer.kind === 'inside') return null;
    if (answer.kind === 'unknown') return { kind: 'unknown', zoneLabel: answer.zoneLabel };

    const priced = await pricingService.priceAdditionalService(OUT_OF_AREA_CODE, {
      quantity: answer.km,
      rateCardId,
    });
    return {
      kind: 'outside',
      km: answer.km,
      zoneLabel: answer.zoneLabel,
      amountExGst: priced.amountExGst,
      // Word for word what `chargeOutOfArea` puts on the job.
      description: `${priced.label} — ${String(answer.km)} km beyond ${answer.zoneLabel}`,
    };
  } catch (error) {
    log.warn({ err: error }, 'out-of-area estimate could not be worked out');
    return null;
  }
}

/* ── Scoping ─────────────────────────────────────────────────────────────── */

function isCustomer(caller: Caller): boolean {
  return caller.roles.some((role) => CUSTOMER_ROLES.has(role));
}

/**
 * What this caller is allowed to see.
 *
 * ── The three boundaries ──────────────────────────────────────────────────
 *  • Office staff see everything.
 *  • A customer administrator sees their whole account.
 *  • A site supervisor sees only the jobs THEY raised — because with sites
 *    removed (Matt, 0:29) there is nothing else left to scope them by, and
 *    Matt asked for exactly this at 18:15: *"I just want to make sure site
 *    supervisors can submit their jobs and be able to see the jobs they've
 *    submitted."*
 *
 * A supervisor who is also an administrator gets the wider of the two, which is
 * why the supervisor clause checks that they are NOT an administrator.
 */
function scopeFor(caller: Caller): JobScope {
  if (!isCustomer(caller)) {
    return { accountId: null, bookedByUserId: null, driverId: null };
  }

  const accountId = caller.accountId ?? MATCHES_NOTHING;
  const isSupervisorOnly =
    caller.roles.includes(SITE_SUPERVISOR) && !caller.roles.includes(CUSTOMER_ADMIN);

  return {
    accountId,
    bookedByUserId: isSupervisorOnly ? caller.userId : null,
    driverId: null,
  };
}

/**
 * Who may change a job that already exists.
 *
 * A customer administrator may cancel and reschedule their own work — that is
 * the point of the portal. A site supervisor may not: they raise pickups, and
 * cancelling one their site is waiting on is a decision for whoever runs the
 * account.
 */
function assertMayChange(caller: Caller): void {
  const allowed =
    caller.roles.some((role) => OFFICE_ROLES.has(role)) || caller.roles.includes(CUSTOMER_ADMIN);

  if (!allowed) {
    throw AppError.forbidden('Ask your account administrator to change a booked pickup');
  }
}

function isCancellable(status: Job['status']): boolean {
  return (CANCELLABLE_FROM as readonly string[]).includes(status);
}

/* ── Resolving a draft ───────────────────────────────────────────────────── */

/**
 * The pin this job will carry, and an honest account of where it came from (I3).
 *
 * ── Why this can only ever succeed ────────────────────────────────────────
 * The suburb the office PICKED already gives a usable answer, and it is the
 * answer every job booked before this existed carries. So there is no failure
 * mode worth propagating: Google being slow, rate-limited, unconfigured or
 * simply ignorant of a three-week-old street all land in the same place —
 * the suburb pin, marked as such. A booking must never fail because a map
 * lookup did.
 *
 * ── The two gates, and why a pin has to pass both ─────────────────────────
 * 1. PRECISION. `block` and `approximate` are Google saying "somewhere on this
 *    street" or "somewhere in this locality" — the same class of answer the
 *    suburb pin already is. Storing one would swap a pin we can explain for one
 *    we cannot, while marking the job as precisely located.
 * 2. DRIFT. Google will answer a half-built estate's address with a real street
 *    of the same name in another state, at full ROOFTOP confidence, because as
 *    far as it knows that IS the address. The suburb is the one part a human
 *    definitely chose from a list, so a result too far from it loses.
 *
 * A rejected pin is logged with what was rejected and why. "Why is this job on
 * the suburb centre?" is otherwise unanswerable after the fact, and the honest
 * fallback would be indistinguishable from the geocoder never having run.
 */
async function resolveLocation(
  draft: JobDraft,
  place: { suburb: string; postcode: string; state: string; latitude: number; longitude: number },
): Promise<{ latitude: number; longitude: number; locationSource: LocationSource }> {
  const suburbPin = {
    latitude: place.latitude,
    longitude: place.longitude,
    locationSource: 'suburb' as const,
  };

  const addressLine = draft.addressLine.trim();
  if (addressLine === '') return suburbPin;

  /*
   * ⚠️ Belt AND braces. The provider's contract is that it returns null rather
   * than throwing, and it honours that — but the promise being made here is
   * that a BOOKING cannot fail because of a map lookup, and that promise should
   * not rest on a second file continuing to be careful. One catch is cheaper
   * than the incident where it was not.
   */
  let point: Awaited<ReturnType<MapsProvider['geocode']>>;
  try {
    point = await getMapsProvider().geocode({
      addressLine,
      suburb: place.suburb,
      postcode: place.postcode,
      state: place.state,
    });
  } catch (error) {
    log.warn({ err: error, suburb: place.suburb }, 'geocode threw — keeping the suburb pin');
    return suburbPin;
  }

  if (!point) return suburbPin;

  if (!isPrecise(point)) {
    log.debug(
      { suburb: place.suburb, precision: point.precision },
      'geocode was no more precise than the suburb — keeping the suburb pin',
    );
    return suburbPin;
  }

  const driftKm = distanceKm(point, place);
  if (driftKm > env.GEOCODE_MAX_DRIFT_KM) {
    log.warn(
      {
        suburb: place.suburb,
        driftKm: Math.round(driftKm),
        maxKm: env.GEOCODE_MAX_DRIFT_KM,
        matched: point.formattedAddress,
      },
      'geocode landed too far from the chosen suburb — keeping the suburb pin',
    );
    return suburbPin;
  }

  return {
    latitude: point.latitude,
    longitude: point.longitude,
    locationSource: 'geocoded',
  };
}

/**
 * The account, the place and the purchase order behind a booking form.
 *
 * All three are resolved SERVER-SIDE from ids. The browser sends `accountId`,
 * `placeId` and `purchaseOrderId` and nothing else about any of them — sending
 * the zone, the rate card or the area would let a caller nominate its own, and
 * all three decide the price (M6.3).
 */
async function resolveDraft(draft: JobDraft, caller: Caller) {
  const scope = scopeFor(caller);

  /*
   * The account is fetched through the caller's OWN scope, so a customer cannot
   * book a job against somebody else's account by pasting its id. For office
   * staff the scope is unrestricted and this is an ordinary lookup.
   */
  const account = await accountRepository.findById(draft.accountId, {
    accountId: scope.accountId,
  });

  if (!account) {
    throw AppError.validation('That account could not be found', [
      { path: 'accountId', message: 'Choose an account from the list' },
    ]);
  }

  // Throws a 422 against `placeId` when the suburb is not one PlastaGo services.
  const place = await placeService.require(draft.placeId);
  // And against `freightItemId` when the item is unknown or switched off (2 Nov).
  const item = await freightItemService.requireBookable(draft.freightItemId);
  assertQuantityFits(item, draft.itemQuantity);

  const purchaseOrder = await resolvePurchaseOrder(draft, account.id);

  return { account, place, purchaseOrder, item };
}

/**
 * A quantity above one only means something on a SET-PRICE item (6 Nov).
 *
 * A plasterboard job is priced on its m² or its weight charge, so "3 ×
 * Plasterboard — bagged" would be a count nothing reads, shown to the driver
 * and printed on the invoice line as if it had been charged. Refused rather
 * than quietly stored as 1, so the caller learns the form sent something wrong.
 */
function assertQuantityFits(item: FreightItem, itemQuantity: number): void {
  if (item.pricing !== 'set-price' && itemQuantity !== 1) {
    throw AppError.validation(`${item.name} is priced on its m² or weight, not by quantity`, [
      {
        path: 'itemQuantity',
        message: `Leave the quantity at 1 — ${item.name} is not charged per item`,
      },
    ]);
  }
}

/**
 * M2.12 — the confirmed purchase order this booking is against.
 *
 * ── Why the order's figures win over the form's ───────────────────────────
 * Because the purchase order IS the authority. It is what the builder issued,
 * what their accounts system matches an invoice against, and what states the
 * area PlastaGo is being paid for. A typed area that disagreed with it would
 * produce an invoice the builder rejects — and nobody would know why for weeks
 * (Matt, 9:56).
 *
 * So `expectedAreaM2`, `bagCount` and `poNumber` are taken from the stored
 * record and whatever arrived in the draft for those three fields is ignored.
 * That is the same rule as `placeId` supplying the zone.
 *
 * Returns null for a booking with no order behind it, which is every contractor
 * and most phone bookings.
 */
async function resolvePurchaseOrder(
  draft: JobDraft,
  accountId: string,
): Promise<BookablePurchaseOrder | null> {
  if (draft.purchaseOrderId === null) return null;

  /*
   * Fetched through the ACCOUNT, so a caller cannot attach another customer's
   * purchase order by pasting its id — the constraint is in the query, not a
   * check afterwards.
   */
  const order = await purchaseOrderRepository.findForAccount(draft.purchaseOrderId, accountId);

  if (!order) {
    throw AppError.validation('That purchase order could not be found on this account', [
      { path: 'purchaseOrderId', message: 'Choose a purchase order from the list' },
    ]);
  }

  /*
   * ⚠️ Wisdom's order states it in capitals: *"ONE PURCHASE ORDER NUMBER ONLY
   * PER TAX INVOICE."* An invoice is raised per job, so a second job against one
   * order bills the builder twice under a number their accounts system has
   * already closed.
   *
   * The unique index enforces this. Checking here means the second caller gets a
   * sentence naming the job that took it, rather than a duplicate-key error.
   */
  const taken = await jobsForPurchaseOrders([order.id]);
  const existing = taken.get(order.id);

  if (existing !== undefined) {
    throw AppError.conflict(
      `Purchase order ${order.poNumber} is already on job ${String(existing)}. ` +
        'A builder pays one purchase order once — book this pickup against a different order.',
    );
  }

  return order;
}

/**
 * The two quantities that price a job, from whichever source is authoritative.
 *
 * ── One function, because the preview and the create must not disagree ────
 * `preview` is the figure quoted down the phone and `create` is the figure
 * invoiced. If each decided the area for itself they would drift, and the way
 * you find out is a customer comparing the quote against the invoice (see the
 * note on `pricingService`).
 *
 * ⚠️ Null is not zero, and the difference is money.
 *
 * Matt, 31:04, on the Wisdom order: *"we're on a fixed price with them. So they
 * don't actually give us square metres… they just give us a line item."* A zero
 * would price the job at the call-out fee AND silently drop the stop out of the
 * m²-weighted tip-off split, handing its share of recovered tonnage to everyone
 * else on the run — on a figure that ends up on a diversion certificate.
 *
 * So a fixed-price order legitimately yields null here, and that is correct
 * rather than missing.
 */
function quantitiesFor(
  draft: JobDraft,
  purchaseOrder: BookablePurchaseOrder | null,
): { expectedAreaM2: number | null; bagCount: number } {
  if (purchaseOrder) {
    return {
      // Already null on a fixed-price order. Passed through untouched.
      expectedAreaM2: purchaseOrder.expectedAreaM2,
      /*
       * The order states an allowance — "Bulka Bag (500m2 plasterboard per
       * bag), 2.00 Each". Zero where it states none, because `bagCount` is a
       * count of bags actually allowed for and the contract makes it
       * non-nullable.
       */
      bagCount: purchaseOrder.bagAllowance ?? 0,
    };
  }

  return {
    // Zero from a form means "nobody has told us yet", which is not an area of
    // nothing. See the warning above.
    expectedAreaM2: draft.expectedAreaM2 > 0 ? draft.expectedAreaM2 : null,
    bagCount: draft.bagCount,
  };
}

/* ── Dates ───────────────────────────────────────────────────────────────── */

/**
 * M2.4a — the target date is the ready date plus the SLA in BUSINESS days.
 *
 * Weekends are skipped because the trucks do not run on them, so counting them
 * would promise a collection on a Sunday. Public holidays are not modelled: NSW
 * has its own calendar and getting it wrong in either direction is worse than a
 * rule everybody understands.
 *
 * UTC arithmetic throughout on a date-only value, so a server in another
 * timezone cannot shift the answer by a day.
 */
function addBusinessDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);

  if (Number.isNaN(date.getTime())) {
    throw AppError.validation('That is not a valid date', [
      { path: 'readyDate', message: 'Choose a date from the calendar' },
    ]);
  }

  let remaining = days;
  while (remaining > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    const day = date.getUTCDay();
    if (day !== 0 && day !== 6) remaining -= 1;
  }

  return date.toISOString().slice(0, 10);
}
