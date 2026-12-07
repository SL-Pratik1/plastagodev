import {
  pickupName,
  type AwaitingCallUp,
  type CallUpRequest,
  type PageMeta,
  type PortalBookingDraft,
  type PortalChangeRequest,
  type PortalDashboard,
  type PortalJob,
  type PortalJobEdit,
  type PortalJobListItem,
  type PortalJobMessage,
  type PortalJobMessageDraft,
  type PortalScope as PortalScopeContract,
  type PricePreview,
  type ReadinessCertification,
  type Role,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { assertPlausibleReadyDate } from '../../lib/ready-date.js';
import { notificationService } from '../notifications/notification.service.js';
import { accountRepository } from '../accounts/account.repository.js';
import { brandRepository } from '../brands/brand.repository.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import { freightItemService } from '../freight-items/freight-item.service.js';
import { jobRepository, pricingInputsFor } from '../jobs/job.repository.js';
import { jobService, type Caller as JobCaller } from '../jobs/job.service.js';
import { callUpService, type CallUpOutcome } from '../queues/call-up.service.js';
import { pricingService } from '../settings/pricing.service.js';
import { termsService } from '../terms/terms.service.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { portalRepository, type PortalJobsQuery, type PortalScope } from './portal.repository.js';

const log = logger.child({ module: 'portal' });

/**
 * The customer portal (M5).
 *
 * ── The rule the whole domain turns on ────────────────────────────────────
 * A customer sees their own work and nothing else. A builder seeing another
 * builder's job would expose what a competitor pays, which is the worst failure
 * this system can have — so the scope comes from the SESSION, never from a
 * parameter, and it is folded into every query in the repository.
 *
 * ── Two customers, two journeys (Matt, 21:55) ─────────────────────────────
 * A BUILDER has site supervisors and a short booking form, because the area and
 * bag count already came off the purchase order. A CONTRACTOR gets one login, no
 * supervisors, and a form that asks for everything — because that form IS the
 * authorisation: *"they're just going to fill out the form"* (22:53).
 */

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
  accountId: string | null;
}

const CUSTOMER_ADMIN: Role = 'customer-administrator';
const SITE_SUPERVISOR: Role = 'customer-site-supervisor';

export const portalService = {
  /**
   * Resolved from the session on every page load.
   *
   * Cheap and cached hard, because every portal screen needs it — and because
   * `canSeePricing` decides what the server is willing to send, so it must be
   * the same answer everywhere.
   */
  async scope(caller: Caller): Promise<PortalScopeContract> {
    const account = await requireAccount(caller);
    const brand = await brandRepository.findLetterhead(account.brandId);

    return {
      accountId: account.id,
      accountName: account.name,
      customerCode: account.code,
      accountType: account.accountType,
      capturesWeight: account.captureMode === 'area-and-weight',
      poRequired: account.poPolicy === 'required-before-invoice',
      /*
       * Their BRAND's prefix travels with the scope because the customer has to
       * quote the same number back when they pay (Matt, 7:07), and the portal
       * cannot read brands. One account is on one brand, so one prefix is right
       * for every invoice they can see.
       */
      invoiceNumberPrefix: brand?.invoicePrefix ?? '',
      canSeePricing: canSeePricing(caller),
      /*
       * What this field is NOT: the enforcement. The server narrows the query
       * regardless. This only tells the UI what to say about the narrowing —
       * "showing jobs you raised" rather than a silently short list.
       */
      visibility: isSupervisorOnly(caller) ? 'own-jobs' : 'account',
      // Per freight item since 16 Nov — an item may have its own weight charge.
      fixedPriceZoneIds: await settingsRepository.fixedPriceZoneIds(
        account.rateCardId,
        todayInSydney(),
        await portalFreightItemId(0),
      ),
      baggedFixedPriceZoneIds: await settingsRepository.fixedPriceZoneIds(
        account.rateCardId,
        todayInSydney(),
        await portalFreightItemId(1),
      ),
      // Where the form asks for kg instead of m² (16 Nov).
      kgPricedZoneIds: await settingsRepository.kgPricedZoneIds(
        account.rateCardId,
        todayInSydney(),
        await portalFreightItemId(0),
      ),
      baggedKgPricedZoneIds: await settingsRepository.kgPricedZoneIds(
        account.rateCardId,
        todayInSydney(),
        await portalFreightItemId(1),
      ),
      receivesCertificates: account.receivesCertificates,
      // The same question the portal gate asks — see `termsService.pendingFor`.
      mustSignTerms: await termsService.pendingFor(caller),
    };
  },

  /**
   * M5.7 — the screen that replaces phoning the office.
   *
   * The fields answer the questions that generate those calls: where is my
   * pickup, is anything late, what did we divert. A dashboard that answers a
   * question nobody rings about is one nobody opens.
   */
  async dashboard(caller: Caller): Promise<PortalDashboard> {
    const account = await requireAccount(caller);
    const scope = scopeFor(caller, account.id);

    const counts = await portalRepository.dashboardCounts(scope);

    /*
     * Money only for an administrator (M1.5). A supervisor's dashboard gets
     * null, not zero — zero would read as "nothing outstanding", which is a
     * different and wrong statement.
     */
    const outstanding = canSeePricing(caller)
      ? await portalRepository.outstandingInvoices(account.id)
      : null;

    return {
      generatedAt: new Date().toISOString(),
      openJobs: counts.openJobs,
      nextPickup: counts.nextPickup
        ? {
            jobId: counts.nextPickup._id.toHexString(),
            jobNumber: counts.nextPickup.jobNumber,
            siteName: counts.nextPickup.siteName,
            readyDate: counts.nextPickup.readyDate,
            status: counts.nextPickup.status,
            driverName: counts.nextPickup.driverName,
          }
        : null,
      atRiskJobs: counts.atRiskJobs,
      completedThisMonth: counts.completedThisMonth,
      areaThisMonthM2: counts.areaThisMonthM2,
      /*
       * ⚠️ Null on an m²-only account, not zero. A zero would read as "we
       * recovered nothing this month" to a customer who never buys weight
       * capture — see M2.3.
       */
      tonnesThisMonth:
        account.captureMode === 'area-and-weight'
          ? Math.round(counts.weightThisMonthKg / 100) / 10
          : null,
      // Exact, for the dashboard card — the tonnes above are rounded (30 Nov).
      weightThisMonthKg:
        account.captureMode === 'area-and-weight' ? counts.weightThisMonthKg : null,
      outstandingInvoiceCount: outstanding?.count ?? null,
      outstandingInvoiceTotalIncGst: outstanding?.totalIncGst ?? null,
      /*
       * M8.3 — the direct attack on futile pickups. The reminder asks whether
       * the site is ready; this is where an unanswered ask becomes visible.
       */
      awaitingReadinessConfirmation: counts.awaitingReadiness,
    };
  },

  async jobs(
    query: PortalJobsQuery,
    caller: Caller,
  ): Promise<{ data: PortalJobListItem[]; meta: PageMeta }> {
    const account = await requireAccount(caller);
    return portalRepository.listJobs(query, scopeFor(caller, account.id), canSeePricing(caller));
  },

  async job(id: string, caller: Caller): Promise<PortalJob> {
    const account = await requireAccount(caller);

    const job = await portalRepository.findJob(
      id,
      scopeFor(caller, account.id),
      canSeePricing(caller),
      caller.userId,
    );

    // 404, not 403 — a 403 would confirm another customer's job exists.
    if (!job) throw AppError.notFound('No such job');

    return job;
  },

  /**
   * M5.1 — book a pickup. Roughly four fields, against today's seventeen.
   *
   * The account, the builder and the contact are absent by design: the session
   * already knows them, and the account name being free text is exactly why
   * leads currently arrive disguised as jobs.
   */
  async book(draft: PortalBookingDraft, caller: Caller): Promise<PortalJobListItem> {
    const account = await requireAccount(caller);

    /*
     * The same guard the office paths carry (`jobs`, and the futile reschedule
     * in `queues`). The portal walked straight past it: a customer could book —
     * or edit — a pickup ready in 2020 or in 2099, and the API took both. The
     * browser date input suggests a minimum and nothing enforces one, so a
     * mistyped year produced a job either permanently overdue at the top of
     * every at-risk list, or invisible below the fold forever. `targetDate` is
     * derived from this, so the SLA clock inherits the mistake.
     */
    assertPlausibleReadyDate(draft.readyDate);

    /*
     * M2.10 — a PO-required account cannot book without a reference. Refused
     * here rather than at invoicing, because the moment to ask a builder for
     * their PO number is while they are filling in the form, not three weeks
     * later when the invoice will not go out.
     */
    /*
     * ⚠️ Choosing a purchase order SATISFIES the policy.
     *
     * A confirmed order carries its own number, and that number is better than
     * a typed one — it is the string the builder's accounts system matches, and
     * a retyped copy can differ from it by a character (M2.12). Demanding the
     * text as well would be asking somebody to transcribe a document PlastaGo
     * is already holding.
     */
    if (
      account.poPolicy === 'required-before-invoice' &&
      draft.purchaseOrderId === null &&
      !draft.poNumber.trim()
    ) {
      throw AppError.validation('This account needs a purchase order', [
        {
          path: 'poNumber',
          message:
            'Choose the purchase order, or enter the PO reference — your invoice cannot be sent without it',
        },
      ]);
    }

    /*
     * The certification is three separate promises, and all three are required.
     * Zod already enforces `literal(true)` on each; this is the second gate, so
     * a future caller that skips validation still cannot book uncertified work.
     */
    assertCertified(draft.certification);

    // Reuses the office's own booking path, so a portal job and an office job
    // are the same job — same numbering, same pricing, same events.
    const created = await jobService.create(
      {
        accountId: account.id,
        // Built, never typed (Matt, 21 Oct) — whatever the browser sent.
        siteName: pickupName(draft.lotNumber, draft.addressLine),
        lotNumber: draft.lotNumber,
        addressLine: draft.addressLine,
        placeId: draft.placeId,
        builderName: draft.builderName,
        accessNotes: draft.accessNotes,
        gateHours: draft.gateHours,
        inductionRequired: draft.inductionRequired,
        craneAvailable: draft.craneAvailable,
        siteContactName: draft.siteContactName,
        siteContactMobile: draft.siteContactMobile,
        siteContactEmail: draft.siteContactEmail,
        poNumber: draft.poNumber,
        // Overrides the number, the area and the bag count when set. See the
        // field on `PortalBookingDraftSchema`.
        purchaseOrderId: draft.purchaseOrderId,
        readyDate: draft.readyDate,
        serviceLevel: draft.serviceLevel,
        freightItemId: await portalFreightItemId(draft.bagCount),
        // The portal books plasterboard only, which is never priced per item.
        itemQuantity: 1,
        /*
         * ⚠️ Null means "the purchase order has it" — the builder's supervisor
         * genuinely does not know (Matt, 29:21). The office booking path takes a
         * number, so null becomes 0 there and is stored back as null.
         */
        expectedAreaM2: draft.expectedAreaM2 ?? 0,
        // Per-kg pricing (16 Nov).
        expectedWeightKg: draft.expectedWeightKg ?? null,
        bagCount: draft.bagCount,
        notes: draft.notes,
      },
      toJobCaller(caller),
      undefined,
      // The m² is required unless this customer is on a fixed price here.
      { requireArea: true },
    );

    // The certification is filed against the job it certifies, immediately.
    await portalRepository.certify({
      jobId: created.id,
      jobReady: draft.certification.jobReady,
      truckAccessible: draft.certification.truckAccessible,
      freeOfContaminants: draft.certification.freeOfContaminants,
      certifiedByUserId: caller.userId,
      certifiedByName: caller.name,
      certifiedByCompany: account.name,
    });

    log.info(
      { jobId: created.id, jobNumber: created.jobNumber, accountId: account.id, by: caller.name },
      'job booked in the portal',
    );

    const job = await portalRepository.findJob(
      created.id,
      scopeFor(caller, account.id),
      canSeePricing(caller),
      caller.userId,
    );
    if (!job) throw new Error('Job vanished immediately after being booked');

    return job;
  },

  /**
   * M6.9 — the estimate, for roles that may see pricing.
   *
   * ⚠️ Refused outright for a site supervisor (M1.5). Not hidden in the UI:
   * the figure never leaves the server.
   */
  /**
   * The orders on this account with no job yet (M2.12b).
   *
   * ── Why the customer sees this list at all ────────────────────────────────
   * Matt, 30:40: *"this guy, he can log into his portal and that job, that PO
   * that we got will be sitting there on his account and he can go call this up
   * for the 21st because this email is not coming to us."*
   *
   * The builders' own systems drop these notices, and when they do the work
   * still has to happen. This is the screen that makes that recoverable without
   * a phone call to the office.
   */
  async awaitingCallUp(
    query: { page: number; pageSize: number },
    caller: Caller,
  ): Promise<{ data: AwaitingCallUp[]; meta: PageMeta }> {
    const account = await requireAccount(caller);

    /*
     * ⚠️ The account comes from the SESSION, never from the request. No portal
     * route takes an account id, which is what stops a URL widening what a
     * customer can see — see the note on the router.
     */
    /*
     * ⚠️ And a site supervisor sees only the orders that name THEM, the same
     * line the portal draws around their jobs (`scopeFor`). Account-wide, one
     * supervisor saw — and could book — every other supervisor's sites on the
     * builder's account. An administrator keeps the account-wide view.
     */
    return callUpService.listAwaiting(
      {
        accountId: account.id,
        siteSupervisorUserId: isSupervisorOnly(caller) ? caller.userId : null,
        page: query.page,
        pageSize: query.pageSize,
      },
      { ...caller, accountId: account.id },
    );
  },

  /**
   * Calling one of their own orders up (Matt, 29:03).
   *
   * Two taps rather than a booking form: everything about the job is already on
   * the order, which is the whole reason a supervisor can do this at all — they
   * cannot answer an area or a bag allowance, and should not be asked.
   */
  async callUp(
    purchaseOrderId: string,
    request: CallUpRequest,
    caller: Caller,
  ): Promise<CallUpOutcome> {
    const account = await requireAccount(caller);

    // Scoped in the service by `accountId`, so an order belonging to another
    // account is a 404 here exactly as it is in the office queue.
    return callUpService.callUpByHand(
      purchaseOrderId,
      request,
      { ...caller, accountId: account.id },
      isSupervisorOnly(caller) ? { siteSupervisorUserId: caller.userId } : null,
    );
  },

  /**
   * The booking form's plain "an out-of-area charge applies" note (7 Dec) —
   * for EVERY portal login, a site supervisor included: no figure is in it.
   * The account is still resolved so a login without one is refused, as every
   * other portal read is.
   */
  async outOfArea(
    query: { placeId: string; address: string },
    caller: Caller,
  ): Promise<{ outOfArea: boolean }> {
    await requireAccount(caller);
    return { outOfArea: await jobService.willBeOutOfArea(query.placeId, query.address) };
  },

  async quote(draft: PortalBookingDraft, caller: Caller): Promise<PricePreview> {
    const account = await requireAccount(caller);

    if (!canSeePricing(caller)) {
      throw AppError.forbidden('Pricing is not shown on your login');
    }

    return jobService.preview(
      {
        accountId: account.id,
        siteName: draft.siteName,
        lotNumber: draft.lotNumber,
        addressLine: draft.addressLine,
        placeId: draft.placeId,
        builderName: draft.builderName,
        accessNotes: draft.accessNotes,
        gateHours: draft.gateHours,
        inductionRequired: draft.inductionRequired,
        craneAvailable: draft.craneAvailable,
        siteContactName: draft.siteContactName,
        siteContactMobile: draft.siteContactMobile,
        siteContactEmail: draft.siteContactEmail,
        poNumber: draft.poNumber,
        // Overrides the number, the area and the bag count when set. See the
        // field on `PortalBookingDraftSchema`.
        purchaseOrderId: draft.purchaseOrderId,
        readyDate: draft.readyDate,
        serviceLevel: draft.serviceLevel,
        freightItemId: await portalFreightItemId(draft.bagCount),
        // The portal books plasterboard only, which is never priced per item.
        itemQuantity: 1,
        expectedAreaM2: draft.expectedAreaM2 ?? 0,
        expectedWeightKg: draft.expectedWeightKg ?? null,
        bagCount: draft.bagCount,
        notes: draft.notes,
      },
      toJobCaller(caller),
    );
  },

  /**
   * M5.4 — a direct edit, allowed only while the job is still editable.
   *
   * The client's own rule: freely editable until it reaches a run sheet. After
   * that the driver has it and the day is planned around it, so a change becomes
   * a request instead — `requestChange` below.
   */
  async editJob(id: string, input: PortalJobEdit, caller: Caller): Promise<PortalJobListItem> {
    const account = await requireAccount(caller);
    const scope = scopeFor(caller, account.id);

    const existing = await portalRepository.findJobForEdit(id, scope);
    if (!existing) throw AppError.notFound('No such job');

    if (!existing.editable) {
      throw AppError.conflict(
        'This pickup is already allocated to a run — send a change request instead',
      );
    }

    // See the note in `book` — an edit moves the ready date too, and restarts
    // the SLA clock from it.
    assertPlausibleReadyDate(input.readyDate);

    const priced = await pricingInputsFor(id);
    if (!priced) throw AppError.notFound('No such job');

    // The same rule as booking: bags asked for means bagged. An item the
    // office chose — a hook bin, or anything else without a system role — is
    // the office's to change, never the portal's.
    const current = await freightItemRepository.findById(priced.freightItemId);
    const freightItemId =
      current && current.role === null
        ? priced.freightItemId
        : await portalFreightItemId(input.bagCount);

    /*
     * The edit is held to the booking form's rule — Matt, 21 Oct: exact m²
     * from everyone not on a fixed price. Asked of the pricing service on the
     * EDITED date, which is the date the job will be priced on.
     */
    /*
     * The kg, where the form sent one (1 Dec live QA): the booking form asks
     * for it, and the edit had no box — a customer who booked 250 kg could
     * not correct it. An older client sends none, and the stored kg stands.
     */
    const expectedWeightKg =
      input.expectedWeightKg === undefined ? priced.expectedWeightKg : input.expectedWeightKg;

    const quote = await pricingService.quote({
      rateCardId: account.rateCardId,
      zoneId: priced.zoneId,
      expectedAreaM2: input.expectedAreaM2,
      expectedWeightKg,
      bagCount: input.bagCount,
      freightItemId,
      // The office's two hook bins stay two; a portal item is always one.
      itemQuantity: freightItemId === priced.freightItemId ? priced.itemQuantity : 1,
      onDate: input.readyDate,
    });
    if (quote.areaPriced && input.expectedAreaM2 === null) {
      throw AppError.validation('Enter the exact square metres', [
        {
          path: 'expectedAreaM2',
          message: 'Enter the exact square metres, e.g. 972.62 — this pickup is charged per m²',
        },
      ]);
    }
    // Booking's rule (16 Nov): a per-kg pickup cannot be priced without its kg.
    if (quote.weightPriced && input.expectedWeightKg !== undefined && !expectedWeightKg) {
      throw AppError.validation('Enter the kg', [
        { path: 'expectedWeightKg', message: 'Enter the kg — this pickup is charged per kg' },
      ]);
    }

    const slaBusinessDays = await settingsRepository.slaBusinessDays();
    // A different item brings its own brand with it (6 Nov) — invoices follow the item.
    const swapped =
      freightItemId === priced.freightItemId
        ? null
        : await freightItemRepository.findById(freightItemId);

    const changed = await portalRepository.editJob(id, scope, {
      readyDate: input.readyDate,
      // The SLA clock restarts from the customer's new ready date (M2.4a).
      targetDate: addBusinessDays(input.readyDate, slaBusinessDays),
      expectedAreaM2: input.expectedAreaM2,
      ...(input.expectedWeightKg === undefined ? {} : { expectedWeightKg }),
      bagCount: input.bagCount,
      freightItemId,
      ...(swapped ? { brandId: swapped.brandId } : {}),
      serviceLevel: input.serviceLevel,
      poNumber: input.poNumber.trim() || null,
      notes: input.notes,
    });

    if (!changed) {
      // The allocator put it on a run between the read and the write.
      throw AppError.conflict('That pickup was allocated while you were editing it — reload');
    }

    /*
     * Found by us: the m² and the bags ARE the price. Saving them without
     * re-pricing left the booked figure on the job, and the invoice is a
     * straight copy of the job's charge lines — so it went out on the old area.
     */
    if (
      input.expectedAreaM2 !== priced.expectedAreaM2 ||
      expectedWeightKg !== priced.expectedWeightKg ||
      input.bagCount !== priced.bagCount ||
      freightItemId !== priced.freightItemId
    ) {
      await jobService.reprice(id, account.rateCardId, {
        actor: caller.name,
        reason: 'Edited in the portal',
      });
    }

    /*
     * On the job's timeline (1 Dec live QA): a customer's own edit left no
     * trace, so the office saw a different ready date or m² and nothing said
     * who changed it or when. Says what moved, in the customer's words.
     */
    const changes = describeEdit(
      {
        readyDate: existing.readyDate,
        expectedAreaM2: priced.expectedAreaM2,
        expectedWeightKg: priced.expectedWeightKg,
        bagCount: priced.bagCount,
        serviceLevel: existing.serviceLevel,
        poNumber: existing.poNumber,
        notes: existing.notes,
      },
      {
        readyDate: input.readyDate,
        expectedAreaM2: input.expectedAreaM2,
        expectedWeightKg,
        bagCount: input.bagCount,
        serviceLevel: input.serviceLevel,
        poNumber: input.poNumber.trim() || null,
        notes: input.notes,
      },
    );
    if (changes.length > 0) {
      await jobRepository.appendEvent({
        jobId: id,
        label: PORTAL_EDIT_LABEL,
        actor: caller.name,
        status: null,
        detail: changes.join(' · '),
      });
    }

    return this.jobListItem(id, caller);
  },

  /**
   * M5.4 — once the job is on a run sheet, the change routes to the office.
   *
   * Not auto-applied: a reschedule the customer asked for may collide with a run
   * that is already staffed, and only the allocator can see that.
   */
  async requestChange(id: string, input: PortalChangeRequest, caller: Caller): Promise<void> {
    const account = await requireAccount(caller);
    const scope = scopeFor(caller, account.id);

    const existing = await portalRepository.findJobForEdit(id, scope);
    if (!existing) throw AppError.notFound('No such job');

    if (input.kind === 'reschedule' && !input.requestedDate) {
      throw AppError.validation('A reschedule needs a date', [
        { path: 'requestedDate', message: 'Choose when the site will be ready' },
      ]);
    }

    // A second identical ask does not make the office move faster; it makes the
    // queue longer and the customer feel ignored twice.
    if (await portalRepository.hasOpenChangeRequest(id)) {
      throw AppError.conflict(
        'You already have a change request open on this pickup — the office is looking at it',
      );
    }

    await portalRepository.requestChange({
      jobId: id,
      accountId: account.id,
      kind: input.kind,
      requestedDate: input.kind === 'reschedule' ? input.requestedDate : null,
      note: input.note.trim(),
      requestedByUserId: caller.userId,
      requestedByName: caller.name,
    });

    /*
     * ⚠️ The customer is told "Request sent to the office". Until this call
     * existed that was not true of anything: the request was written to
     * `changerequests` and read by no office screen, no queue and no alert,
     * so a reschedule or a cancellation asked for after allocation reached
     * nobody. It is the ONLY channel a customer has once the job is on a run
     * sheet — `editJob` refuses and points them here.
     */
    await notificationService.notifyOffice({
      // The allocator too — whether the run has room is theirs to see.
      audience: 'dispatch',
      category: 'exception',
      /*
       * A cancellation is urgent and the others are not: a truck may be about
       * to be sent to a site that no longer wants it, and that is a wasted run
       * plus a futile charge argument. A reschedule can wait for the queue.
       */
      severity: input.kind === 'cancel' ? 'urgent' : 'action',
      title: `${describeChangeKind(input.kind)} — #${String(existing.jobNumber)}`,
      body: `${caller.name} at ${account.name} asked to ${describeChangeAsk(input)}. ${input.note.trim()}`,
      href: `/admin/queues/change-requests`,
      // They cannot open the queues; the job is where they can act on it.
      allocatorHref: `/admin/jobs/${id}`,
      /*
       * One open request per job is all the service allows, so the job is the
       * subject. A second ask after the first is resolved is genuinely new and
       * gets its own notification.
       */
      subjectKey: `change-request:${id}:${String(Date.now())}`,
      jobId: id,
      jobNumber: existing.jobNumber,
    });

    log.info(
      { jobId: id, kind: input.kind, accountId: account.id, by: caller.name },
      'change request raised from the portal',
    );
  },

  /**
   * M5.5 — flag urgent. The office is alerted and the board highlights it.
   *
   * The badge was always drawn; the alert is new. This comment described both
   * from the beginning and only one of them existed.
   */
  async setUrgency(id: string, urgent: boolean, caller: Caller): Promise<PortalJobListItem> {
    const account = await requireAccount(caller);

    const changed = await portalRepository.setUrgency(id, scopeFor(caller, account.id), urgent);
    if (!changed) {
      throw AppError.notFound('No such job, or it has already been collected');
    }

    log.info({ jobId: id, urgent, by: caller.name }, 'urgency changed from the portal');

    // On the job's timeline, like an edit (1 Dec live QA) — either way.
    await jobRepository.appendEvent({
      jobId: id,
      label: PORTAL_EDIT_LABEL,
      actor: caller.name,
      status: null,
      detail: urgent ? 'Marked urgent' : 'No longer urgent',
    });

    /*
     * ⚠️ The portal tells the customer "The office has been alerted". Nothing
     * was: this method set the flag and logged. The board does draw an Urgent
     * badge, so the flag was visible to anyone already looking at it — but a
     * customer marking a job urgent is precisely the case where nobody is.
     *
     * Only on the way IN. Standing a job back down is not news, and a pair of
     * notifications for somebody toggling a switch twice is how an inbox stops
     * being read.
     */
    if (urgent) {
      const job = await portalRepository.findJobForEdit(id, scopeFor(caller, account.id));

      /*
       * `setUrgency` already returned `changed`, so the job is there. Re-read
       * for its number rather than trusting that: the notification names the
       * job, and a title reading "Marked urgent — #0" is worse than no
       * notification at all.
       */
      if (job) {
        await notificationService.notifyOffice({
          // Sooner means a different run — the allocator's call.
          audience: 'dispatch',
          category: 'exception',
          severity: 'action',
          title: `Marked urgent — #${String(job.jobNumber)}`,
          body: `${caller.name} at ${account.name} needs this pickup sooner. Confirm what is possible.`,
          href: `/admin/jobs/${id}`,
          /*
           * Keyed on the job, not the moment: a customer toggling urgent off
           * and on again is the same ask, and the office does not need it
           * twice. A change REQUEST is keyed with a timestamp instead, because
           * a second one genuinely is a new thing to read.
           */
          subjectKey: `portal-urgent:${id}`,
          jobId: id,
          jobNumber: job.jobNumber,
        });
      }
    }

    return this.jobListItem(id, caller);
  },

  /**
   * M5.2 — certify readiness on a job booked without it, or re-confirm.
   *
   * Writes a NEW record rather than updating the old one. What an invoice
   * dispute asks is "what did they promise, and when" — and a re-confirmation
   * two days before the pickup is a different, stronger fact than one made at
   * booking three weeks earlier.
   */
  async certifyReadiness(
    id: string,
    input: ReadinessCertification,
    caller: Caller,
  ): Promise<PortalJobListItem> {
    const account = await requireAccount(caller);
    const scope = scopeFor(caller, account.id);

    const existing = await portalRepository.findJobForEdit(id, scope);
    if (!existing) throw AppError.notFound('No such job');

    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw AppError.conflict('That pickup is finished — there is nothing left to certify');
    }

    assertCertified(input);

    await portalRepository.certify({
      jobId: id,
      jobReady: input.jobReady,
      truckAccessible: input.truckAccessible,
      freeOfContaminants: input.freeOfContaminants,
      certifiedByUserId: caller.userId,
      certifiedByName: caller.name,
      certifiedByCompany: account.name,
    });

    log.info({ jobId: id, by: caller.name }, 'readiness certified from the portal');
    return this.jobListItem(id, caller);
  },

  /**
   * M2.11 — reply to the office on a pickup's message thread.
   *
   * ── Who may ───────────────────────────────────────────────────────────────
   * Anyone who can see the pickup: an administrator on any of the account's
   * pickups, a site supervisor on the ones they booked. Scoped exactly like
   * reading it, so a pickup the portal will not show is a 404 here too.
   *
   * ── Where it lands ────────────────────────────────────────────────────────
   * On the job's `customer` thread, through the same path the office posts
   * with, so the office reads it in the console's Customer thread and is
   * notified. It can never reach the internal or driver threads: the
   * visibility is fixed here, not taken from the request.
   *
   * Allowed on a finished pickup too. "Why was this one futile?" is asked
   * after the fact, and the office's answer belongs on the job.
   */
  async postMessage(
    id: string,
    draft: PortalJobMessageDraft,
    caller: Caller,
  ): Promise<PortalJobMessage> {
    const account = await requireAccount(caller);

    // 404, not 403 — the same answer as reading a pickup outside the scope.
    const existing = await portalRepository.findJobForEdit(id, scopeFor(caller, account.id));
    if (!existing) throw AppError.notFound('No such job');

    const comment = await jobService.addComment(
      id,
      { body: draft.body, visibility: 'customer' },
      toJobCaller({ ...caller, accountId: account.id }),
    );

    log.info({ jobId: id, accountId: account.id, by: caller.name }, 'message sent from the portal');

    return {
      id: comment.id,
      body: comment.body,
      author: comment.author,
      at: comment.at,
      fromCustomer: true,
      mine: true,
    };
  },

  /** Re-reads one job as a list item, for the mutations that return one. */
  async jobListItem(id: string, caller: Caller): Promise<PortalJobListItem> {
    const account = await requireAccount(caller);

    const job = await portalRepository.findJob(
      id,
      scopeFor(caller, account.id),
      canSeePricing(caller),
      caller.userId,
    );
    if (!job) throw AppError.notFound('No such job');

    return job;
  },
};

/* ── A customer's own edit, on the timeline (1 Dec live QA) ──────────────── */

/** The timeline label for an edit made in the portal. */
export const PORTAL_EDIT_LABEL = 'Changed in the portal';

interface EditableFields {
  readyDate: string;
  expectedAreaM2: number | null;
  expectedWeightKg: number | null;
  bagCount: number;
  serviceLevel: 'standard' | 'urgent';
  poNumber: string | null;
  notes: string;
}

/** "3 Dec 2026" — a plain calendar date, so read in UTC. */
function calendarDate(isoDate: string): string {
  return new Intl.DateTimeFormat('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T00:00:00.000Z`));
}

/**
 * What an edit changed, one phrase each — "Ready date 3 Dec 2026 → 5 Dec 2026".
 * Empty when the customer saved without changing anything: no event then.
 * Notes are named, not quoted — they can be long, and the job shows them.
 */
export function describeEdit(before: EditableFields, after: EditableFields): string[] {
  const changes: string[] = [];
  const amount = (value: number | null, unit: string) =>
    value === null ? 'none' : `${value.toLocaleString('en-AU')} ${unit}`;

  if (before.readyDate !== after.readyDate) {
    changes.push(`Ready date ${calendarDate(before.readyDate)} → ${calendarDate(after.readyDate)}`);
  }
  if (before.expectedAreaM2 !== after.expectedAreaM2) {
    changes.push(
      `m² ${amount(before.expectedAreaM2, 'm²')} → ${amount(after.expectedAreaM2, 'm²')}`,
    );
  }
  if (before.expectedWeightKg !== after.expectedWeightKg) {
    changes.push(
      `Weight ${amount(before.expectedWeightKg, 'kg')} → ${amount(after.expectedWeightKg, 'kg')}`,
    );
  }
  if (before.bagCount !== after.bagCount) {
    changes.push(`Bags ${String(before.bagCount)} → ${String(after.bagCount)}`);
  }
  if (before.serviceLevel !== after.serviceLevel) {
    changes.push(after.serviceLevel === 'urgent' ? 'Marked urgent' : 'No longer urgent');
  }
  if ((before.poNumber ?? '') !== (after.poNumber ?? '')) {
    changes.push(`Reference ${before.poNumber ?? 'none'} → ${after.poNumber ?? 'none'}`);
  }
  if (before.notes.trim() !== after.notes.trim()) changes.push('Notes changed');
  return changes;
}

/* ── Describing a change request ─────────────────────────────────────────── */

/** The notification title, in the office’s words rather than the enum’s. */
function describeChangeKind(kind: PortalChangeRequest['kind']): string {
  if (kind === 'cancel') return 'Cancellation requested';
  if (kind === 'reschedule') return 'Reschedule requested';
  return 'Change requested';
}

/** The body, so the notification says what was actually asked for. */
function describeChangeAsk(input: PortalChangeRequest): string {
  if (input.kind === 'cancel') return 'cancel this pickup';
  if (input.kind === 'reschedule') {
    return input.requestedDate ? `move it to ${input.requestedDate}` : 'move it';
  }
  return 'change something about it';
}

/* ── Scoping ─────────────────────────────────────────────────────────────── */

function isSupervisorOnly(caller: Caller): boolean {
  // A supervisor who is ALSO an administrator gets the wider view.
  return caller.roles.includes(SITE_SUPERVISOR) && !caller.roles.includes(CUSTOMER_ADMIN);
}

/**
 * M1.5 — a site supervisor never sees money.
 *
 * Used by the repository to null the figures out of the payload entirely, not
 * merely to hide them: what a supervisor must not see, they must not receive.
 */
function canSeePricing(caller: Caller): boolean {
  return !isSupervisorOnly(caller);
}

function scopeFor(caller: Caller, accountId: string): PortalScope {
  return {
    accountId,
    bookedByUserId: isSupervisorOnly(caller) ? caller.userId : null,
  };
}

/**
 * The caller's own account, or a refusal.
 *
 * ⚠️ Reads the account id from the SESSION and nowhere else. There is no portal
 * route that takes an account id, deliberately — a parameter is something that
 * can be changed.
 */
async function requireAccount(caller: Caller) {
  if (!caller.accountId) {
    // A customer-role session with no account is broken, not permissive.
    throw AppError.forbidden('Your login is not linked to a customer account');
  }

  const account = await accountRepository.findById(caller.accountId, {
    accountId: caller.accountId,
  });

  if (!account) throw AppError.forbidden('Your customer account could not be found');

  if (account.status !== 'active') {
    throw AppError.forbidden(
      'This account is not active. Please contact PlastaGo on 1300 395 438.',
    );
  }

  return account;
}

function toJobCaller(caller: Caller): JobCaller {
  return {
    userId: caller.userId,
    name: caller.name,
    roles: caller.roles,
    accountId: caller.accountId,
  };
}

/**
 * Bagged or hand load, for a portal booking — the two system freight items.
 *
 * The "Crane on site" box used to decide this, and it is gone — Matt, 21 Oct:
 * *"There will never be a crane on site."* Bags asked for means bagged.
 */
async function portalFreightItemId(bagCount: number): Promise<string> {
  return (await freightItemService.forRole(bagCount > 0 ? 'bagged' : 'hand-load')).id;
}

/**
 * All three promises, or none.
 *
 * A second gate behind Zod's `literal(true)`. The futile charge stands on this
 * record, so it is worth refusing twice rather than storing a half-certification
 * that reads as a full one.
 */
function assertCertified(certification: ReadinessCertification): void {
  if (
    !certification.jobReady ||
    !certification.truckAccessible ||
    !certification.freeOfContaminants
  ) {
    throw AppError.validation('All three readiness confirmations are required', [
      { path: 'certification', message: 'Confirm all three before booking' },
    ]);
  }
}

/** M2.4a — the SLA is in BUSINESS days; the trucks do not run at weekends. */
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
