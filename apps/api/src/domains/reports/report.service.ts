import type {
  Account,
  Certificate,
  CertificateType,
  FinancialReport,
  FinancialRow,
  MonthlyVolumeReport,
  PageMeta,
  PickupVolumeFilters,
  PickupVolumeReport,
  ReportFilters,
  Role,
  TemplatePreview,
  VolumeRow,
  ZoneVolumeReport,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { centsToMoney, moneyToCents } from '../../lib/money.js';
import { getMailer } from '../../integrations/messaging.js';
import { buildCertificateEmail } from '../../integrations/notice-messages.js';
import { getStorage } from '../../integrations/storage.js';
import { accountRepository } from '../accounts/account.repository.js';
import { weightShownTo, type WeightShown } from '../driver/weight-readings.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { certificateRenderService } from './certificate-render.service.js';
import { reportRepository } from './report.repository.js';

const log = logger.child({ module: 'reports' });

/**
 * Reporting (M9.1–M9.3, M9.6) and diversion certificates (M9.5 · F52).
 *
 * ── Fixed reports, deliberately ───────────────────────────────────────────
 * There is no `run(query)` here and there never will be. F31's custom report
 * builder is v1.1, and Risk 5 names the WYSIWYG designer as the single biggest
 * scope trap in the project — so this is a small set of named reports with
 * parameters, and nothing that could grow into a designer.
 *
 * M9.1 is PARITY, not an improvement: PlastaGo produces the monthly volume
 * report today and at least one customer requires it. It has to exist on day 20.
 */

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
  accountId: string | null;
}

/** Reports carry revenue and margin. Office only. */
const REPORT_ROLES = new Set<Role>(['super-admin', 'operations', 'office-staff']);

/** M9.6 shows margin, which is narrower than volume. */
const FINANCIAL_ROLES = new Set<Role>(['super-admin', 'operations']);

const CUSTOMER_ROLES = new Set<Role>(['customer-administrator', 'customer-site-supervisor']);

export const reportService = {
  /**
   * M9.1 — monthly pickup volume.
   *
   * Grouped by customer, or by SITE once a customer is chosen. That flip is
   * deliberate: "how much did each customer send us" is the portfolio question
   * and "which of my sites" is the next one.
   */
  /**
   * Matt's Pickup Volumes report (2 Nov) — one row per completed pickup, for
   * one customer or several, with the kilograms per day and per zone.
   *
   * Weights are whole kilograms, as his sheet prints them; areas keep two
   * decimals. A customer can only ever see their own — the same scoping the
   * other reports apply.
   */
  async pickupVolumes(filters: PickupVolumeFilters, caller: Caller): Promise<PickupVolumeReport> {
    assertReader(caller);
    const scoped: PickupVolumeFilters = isCustomer(caller)
      ? { ...filters, accountIds: [caller.accountId ?? '000000000000000000000000'] }
      : filters;
    assertRange(scoped);

    return buildPickupVolumeReport(scoped, await weightShownToCaller(caller));
  },

  async monthlyVolume(filters: ReportFilters, caller: Caller): Promise<MonthlyVolumeReport> {
    const scoped = scopeFilters(filters, caller);
    assertReader(caller);
    assertRange(scoped);

    const shown = await weightShownToCaller(caller);
    const [rows, byMonth] = await Promise.all([
      reportRepository.volume(scoped, shown),
      reportRepository.byMonth(scoped),
    ]);

    const totalChargesCents = rows.reduce((sum, row) => sum + row.chargesCents, 0);

    return {
      filters: scoped,
      rows: rows.map((row): VolumeRow => ({
        key: row.key,
        label: row.label,
        jobs: row.jobs,
        areaM2: round(row.areaM2),
        // Null, not zero, where nothing was weighed — see the repository.
        weightKg: row.weightKg === null ? null : round(row.weightKg),
        bags: row.bags,
        chargesExGst: centsToMoney(row.chargesCents),
      })),
      byMonth: byMonth.map((point) => ({
        month: point.month,
        jobs: point.jobs,
        areaM2: round(point.areaM2),
      })),
      totalJobs: rows.reduce((sum, row) => sum + row.jobs, 0),
      totalAreaM2: round(rows.reduce((sum, row) => sum + row.areaM2, 0)),
      totalChargesExGst: centsToMoney(totalChargesCents),
    };
  },

  /** M9.3 — the zone split. Zone mix drives margin: rate and drive distance vary. */
  async zoneVolume(filters: ReportFilters, caller: Caller): Promise<ZoneVolumeReport> {
    const scoped = scopeFilters(filters, caller);
    assertReader(caller);
    assertRange(scoped);

    const rows = await reportRepository.byZone(scoped);

    return {
      filters: scoped,
      rows: rows.map((row) => ({
        zoneId: row.zoneId,
        label: row.label,
        jobs: row.jobs,
        areaM2: round(row.areaM2),
        revenueExGst: centsToMoney(row.revenueCents),
        // Guarded: a zone with no jobs would divide by zero and render NaN.
        averageJobValueExGst:
          row.jobs > 0 ? centsToMoney(Math.round(row.revenueCents / row.jobs)) : '0.00',
      })),
      totalJobs: rows.reduce((sum, row) => sum + row.jobs, 0),
      totalRevenueExGst: centsToMoney(rows.reduce((sum, row) => sum + row.revenueCents, 0)),
    };
  },

  /**
   * M9.6 — the financial summary.
   *
   * ⚠️ The cost side is an ASSUMPTION, not a measurement. It reproduces the
   * margin figure Matt reads today, which applies a flat per-job cost (M6.8).
   * It is returned as `assumedCostPerJobExGst` so the screen can say so — a
   * margin presented as measured, on a cost nobody measured, is worse than no
   * margin at all.
   */
  async financial(filters: ReportFilters, caller: Caller): Promise<FinancialReport> {
    assertFinancial(caller);
    assertRange(filters);

    const settings = await settingsRepository.get();
    const assumedCostCents = moneyToCents(settings.pricing.assumedCostPerJob);

    const [byAccount, byZone] = await Promise.all([
      reportRepository.financial(filters, 'account'),
      reportRepository.financial(filters, 'zone'),
    ]);

    const toRow = (row: (typeof byAccount)[number]): FinancialRow => {
      const totalCents = row.baseRevenueCents + row.additionalCents;
      const costCents = assumedCostCents * row.jobs;
      const marginCents = totalCents - costCents;

      return {
        key: row.key,
        label: row.label,
        jobs: row.jobs,
        baseRevenueExGst: centsToMoney(row.baseRevenueCents),
        additionalServicesExGst: centsToMoney(row.additionalCents),
        totalRevenueExGst: centsToMoney(totalCents),
        assumedCostExGst: centsToMoney(costCents),
        marginExGst: centsToMoney(marginCents),
        /*
         * Margin as a percentage OF REVENUE, and zero when there is none.
         * Dividing by zero revenue gives Infinity, which renders as a number
         * somebody might act on.
         */
        marginPercent: totalCents > 0 ? Math.round((marginCents / totalCents) * 1000) / 10 : 0,
      };
    };

    const accountRows = byAccount.map(toRow);

    return {
      filters,
      byAccount: accountRows,
      byZone: byZone.map(toRow),
      assumedCostPerJobExGst: settings.pricing.assumedCostPerJob,
      // Totalled from the ACCOUNT grouping only. Adding both would double every
      // figure, since the same jobs appear in each.
      totalRevenueExGst: centsToMoney(
        accountRows.reduce((sum, row) => sum + moneyToCents(row.totalRevenueExGst), 0),
      ),
      totalMarginExGst: centsToMoney(
        accountRows.reduce((sum, row) => sum + moneyToCents(row.marginExGst), 0),
      ),
    };
  },

  /* ── M9.5 · certificates ───────────────────────────────────────────────── */

  /**
   * The certificate list.
   *
   * A customer sees their own; the office sees all. Scoped in the query, so a
   * customer's total never counts somebody else's tonnage.
   */
  async certificates(
    query: { page: number; pageSize: number; state?: string | undefined; q?: string | undefined },
    caller: Caller,
  ): Promise<{ data: Certificate[]; meta: PageMeta }> {
    return reportRepository.listCertificates(query, scopeAccount(caller));
  },

  /**
   * M9.5 — prepares a certificate as a DRAFT.
   *
   * Draft first, always. The figures are frozen at issue, and a document that
   * goes straight to issued gives nobody the chance to notice that a tip-off
   * has not been reconciled yet.
   */
  async prepareCertificate(
    input: {
      scope: Certificate['scope'];
      accountId: string;
      from: string;
      to: string;
      jobId?: string | null;
      siteName?: string | null;
    },
    caller: Caller,
  ): Promise<Certificate> {
    assertReader(caller);

    if (input.from > input.to) {
      throw AppError.validation('The period ends before it starts', [
        { path: 'to', message: 'Choose an end date on or after the start date' },
      ]);
    }

    const account = await accountRepository.findById(input.accountId, { accountId: null });
    if (!account) {
      throw AppError.validation('That account could not be found', [
        { path: 'accountId', message: 'Choose an account from the list' },
      ]);
    }

    /*
     * ⚠️ One certificate per job. Two would let the same tonnage be claimed
     * twice in two different Green Star submissions — checked here so the
     * caller gets an explanation rather than a duplicate-key error.
     */
    if (input.jobId && (await reportRepository.certificateExistsForJob(input.jobId))) {
      throw AppError.conflict('That job already has a certificate');
    }

    const figures = await reportRepository.certificateFigures({
      accountId: input.accountId,
      from: input.from,
      to: input.to,
      jobId: input.jobId ?? null,
      siteName: input.siteName ?? null,
      // Only jobs whose kg this customer is shown (7 Dec) — see the repository.
      shown: weightShownTo(account.captureMode),
    });

    if (figures.jobs === 0 && weightShownTo(account.captureMode) === 'per-kg') {
      throw AppError.conflict(
        'This customer is shown square metres only, so only pickups charged per kg can be certified',
      );
    }

    if (figures.jobs === 0) {
      throw AppError.conflict('No completed pickups in that period — there is nothing to certify');
    }

    /*
     * ⚠️ Tonnage comes from the RECONCILED weight (M4.4), never from the priced
     * m². Refusing a zero is deliberate: a certificate claiming nothing was
     * diverted is worse than no certificate, and it almost always means the
     * tip-off has not been reconciled yet.
     */
    if (figures.weightKg <= 0) {
      throw AppError.conflict(
        'No recovered weight has been recorded for those pickups yet — the tip-off may not be reconciled',
      );
    }

    /*
     * The brand it is issued under: the JOBS' brand — their freight items'
     * (Matt, 6 Nov) — not the customer's. A brick pickup is certified as
     * BrickGo. A certificate spanning pickups under two brands cannot be one
     * brand's document, so it is refused before a reference is taken.
     */
    if (figures.brandIds.length > 1) {
      throw AppError.conflict(
        'Those pickups were collected under more than one brand. Prepare a certificate for each pickup instead.',
      );
    }
    const brandId = figures.brandIds[0] ?? account.brandId;

    /*
     * Which certificate (Matt, 16 Nov: "There needs to be 2 different types of
     * recycling certificates: m² & kg / kg only") — chosen on the customer
     * (24 Nov). A pickup with no m² makes it kg only: one figure that is true
     * of them all, rather than an m² that is only some of them.
     */
    const certificateType = certificateTypeFor(
      account.certificateType,
      figures.areaJobs === figures.jobs,
    );

    /*
     * The site, the pickup number and the docket, on a job-scoped certificate.
     *
     * ⚠️ Fetched ONCE, here, and frozen onto the record — never joined at read
     * time. A late reconciliation can move the job underneath us, and the copy
     * an assessor is holding must not start disagreeing with ours because of it.
     */
    const jobContext = input.jobId
      ? await reportRepository.certificateJobContext(input.jobId)
      : null;

    const fields = {
      scope: input.scope,
      accountId: account.id,
      accountName: account.name,
      accountAddress: addressOf(account),
      // The jobs' brand, frozen — see `brandId` on the model and above.
      brandId,
      siteName: input.siteName ?? (input.scope === 'job' ? figures.siteName : null),
      siteAddress: jobContext?.siteAddress ?? null,
      jobId: input.jobId ?? null,
      jobNumber: jobContext?.jobNumber ?? null,
      poNumber: jobContext?.poNumber ?? null,
      collectedOn: jobContext?.collectedOn ?? null,
      collectedAt: jobContext?.collectedAt ?? null,
      periodFrom: input.from,
      periodTo: input.to,
      jobs: figures.jobs,
      // A kg-only certificate prints — and emails — no m² at all.
      areaM2:
        certificateType === 'kg-only' || figures.areaM2 === null ? null : round(figures.areaM2),
      // Whole kilograms — the unit Matt reads a certificate in (2 Nov).
      kgDiverted: Math.round(figures.weightKg),
      certificateType,
      /*
       * Always `weighed`, because the figures query admits nothing else — see
       * the compliance note on `recoveredWeightBasis` in the repository. Stated
       * as a value rather than left to a schema default so the one place that
       * decides eligibility is the same place that records what was decided.
       */
      weightBasis: 'weighed',
      // Which scale weighed them (Matt, 16 Nov), from the same figures query.
      weighingMethod: figures.weighingMethod,
      docketNumber: jobContext?.docketNumber ?? null,
      tippedOffAt: jobContext?.tippedOffAt ?? null,
    } as const;

    /*
     * The number is taken as the record is written. Two certificates prepared
     * at the same moment read the same "next" number; the unique index lets one
     * have it, and the other simply takes the number after.
     */
    let created: { id: string; reference: string } | null = null;
    for (let attempt = 0; attempt < REFERENCE_ATTEMPTS && !created; attempt += 1) {
      const reference = await nextReference();
      const outcome = await reportRepository.createCertificate({ reference, ...fields });
      if ('id' in outcome) created = { id: outcome.id, reference };
      else if (outcome.taken === 'job')
        throw AppError.conflict('That job already has a certificate');
    }
    if (!created) {
      throw AppError.conflict(
        'Another certificate was being numbered at the same moment. Please try again.',
      );
    }
    const { id, reference } = created;

    const certificate = await reportRepository.findCertificate(id, null);
    if (!certificate) throw new Error('Certificate vanished immediately after being created');

    log.info(
      { certificateId: id, reference, accountId: account.id, kg: certificate.kgDiverted },
      'certificate prepared',
    );

    return certificate;
  },

  /**
   * A sample certificate on one brand, as it would print today (2 Nov) — so
   * the office can check the letterhead and the outcome wording it typed.
   */
  async previewCertificate(brandId: string, caller: Caller): Promise<TemplatePreview> {
    assertReader(caller);
    if (isCustomer(caller)) throw AppError.forbidden('Previews are for office staff');
    return certificateRenderService.preview(brandId);
  },

  /**
   * Issues a certificate, freezing its figures.
   *
   * ⚠️ Once issued it cannot be re-issued. It is a document somebody has put
   * into a Green Star pack, and changing the numbers afterwards would leave the
   * copy in that pack disagreeing with ours.
   */
  async issueCertificate(id: string, caller: Caller): Promise<Certificate> {
    assertReader(caller);

    const existing = await reportRepository.findCertificate(id, null);
    if (!existing) throw AppError.notFound('No such certificate');

    if (existing.state === 'issued') {
      throw AppError.conflict(
        `${existing.reference} was already issued on ${existing.issuedAt?.slice(0, 10) ?? 'an earlier date'}`,
      );
    }

    const account = await accountRepository.findById(existing.accountId, { accountId: null });

    /*
     * The customer may have been switched to "m² only" since this draft was
     * prepared (7 Dec, found in QA). Issuing it then would send them kg they are
     * no longer shown, so the draft is checked against the rule NOW: it may
     * stand only if it counts exactly the jobs a fresh draft would.
     */
    if (weightShownTo(account?.captureMode) === 'per-kg') {
      const coverage = await reportRepository.certificateCoverage(id);
      const allowed = coverage
        ? await reportRepository.certificateFigures({ ...coverage, shown: 'per-kg' })
        : null;
      if (
        !allowed ||
        allowed.jobs !== existing.jobs ||
        Math.round(allowed.weightKg) !== existing.kgDiverted
      ) {
        throw AppError.conflict(
          'This customer is now shown square metres only, and this draft counts kg they no longer see, so it cannot be issued. Show them m² and kg again to issue it — otherwise only pickups charged per kg can be certified.',
        );
      }
    }

    /*
     * Who it is emailed to (Matt, 2 Nov: certificate delivery options):
     * everyone on the customer's certificate list — but only for a customer
     * who RECEIVES certificates and has them EMAILED. Portal only, or not a
     * certificate customer at all, sends nothing; it waits in the portal.
     * Frozen onto the record as a readable list, like the rest of it.
     */
    const recipients = recipientsAtIssue(account);
    const issuedTo = recipients.length > 0 ? recipients.join(', ') : null;

    const issued = await reportRepository.issueCertificate(id, issuedTo, caller.name);
    if (!issued) {
      throw AppError.conflict('That certificate was issued by somebody else — reload');
    }

    const certificate = await reportRepository.findCertificate(id, null);
    if (!certificate) throw AppError.notFound('No such certificate');

    log.info(
      { certificateId: id, reference: certificate.reference, issuedTo, by: caller.name },
      'certificate issued',
    );

    /*
     * ⚠️ AFTER the issue is written, and unable to undo it.
     *
     * The record is the certificate; the PDF and the email are how it reaches
     * somebody. A mail server that is down, or a storage bucket that refuses a
     * write, must not roll back a state transition the office has already been
     * told about — they can resend, and the portal carries it either way.
     */
    await deliver(certificate, recipients);

    // Re-read so the caller learns the PDF now exists (`hasPdf`).
    return (await reportRepository.findCertificate(id, null)) ?? certificate;
  },

  /**
   * Re-send an issued certificate to the customer.
   *
   * Reuses the STORED PDF rather than rendering a new one — see
   * `certificateRenderService.bytesForSending`. A resend that produced a
   * different file from the one already in a submission would defeat the point
   * of freezing the figures.
   */
  async resendCertificate(id: string, caller: Caller): Promise<{ sentTo: string | null }> {
    assertReader(caller);

    const certificate = await reportRepository.findCertificate(id, null);
    if (!certificate) throw AppError.notFound('No such certificate');

    if (certificate.state !== 'issued') {
      throw AppError.conflict('That certificate has not been issued yet');
    }

    /*
     * To the customer's addresses NOW, not the ones it was issued to: a resend
     * is usually asked for because the address changed, and the old one is
     * where it already went. A deliberate act by the office, so it is sent
     * even to a portal-only customer — that is what they asked for.
     */
    const account = await accountRepository.findById(certificate.accountId, { accountId: null });
    const sent = await deliver(certificate, account?.certificateEmails ?? []);
    const sentTo = sent.length > 0 ? sent.join(', ') : null;

    log.info({ certificateId: id, sentTo, by: caller.name }, 'certificate resent');
    return { sentTo };
  },

  /**
   * A short-lived link to the stored PDF.
   *
   * ⚠️ Scoped by the caller, and 404 rather than 403 on somebody else's — a 403
   * confirms that a certificate with that id exists, which is a small leak but
   * a free one to avoid.
   */
  async certificatePdfUrl(id: string, caller: Caller): Promise<{ url: string }> {
    assertReader(caller);

    const scope = scopeAccount(caller);
    const certificate = await reportRepository.findCertificate(id, scope);
    if (!certificate) throw AppError.notFound('No such certificate');

    /*
     * A draft has no PDF and must not get one. The document is rendered at
     * issue precisely so what is downloaded cannot disagree with what was
     * frozen — rendering a draft on demand would hand somebody a figure that is
     * still allowed to move.
     */
    if (certificate.state !== 'issued') {
      throw AppError.conflict('That certificate has not been issued yet');
    }

    let key = await reportRepository.certificateStorageKey(id, scope);

    /*
     * Repair rather than refuse. A certificate issued while storage was
     * unavailable is still a valid certificate — its figures are frozen — so
     * the first download renders the missing document from them.
     */
    if (key === null) {
      log.warn({ certificateId: id }, 'issued certificate has no stored pdf — rendering now');
      const context = await certificateRenderService.context();
      key = await certificateRenderService.render(certificate, context);
    }

    return { url: await getStorage().presignDownload(key) };
  },

  /**
   * M9.5 — prepare drafts for every eligible job on a run, automatically.
   *
   * ── Why this fires at TIP-OFF and not at job completion ───────────────────
   * Because at completion the document is not yet knowable. The driver tips off
   * at the END of the run, and that is the moment the weighbridge docket number
   * and the tip date exist — the two things that let somebody else check the
   * tonnage. A draft cut at completion would carry a permanently empty audit
   * block.
   *
   * ── Only for certificate customers, and issued straight away ───────────
   * Matt, 21 Oct: *"That should be sent automatically, but only to certain
   * customers."* A customer with "Receives certificates" ticked gets theirs
   * issued and emailed here; everybody else gets nothing — not even a draft
   * for the office to wonder about.
   *
   * ⚠️ Never throws. This runs on the back of a driver's tip-off, and a
   * certificate that could not be prepared must not fail a reconciliation that
   * is already written. The office can still prepare one by hand.
   */
  async autoPrepareForRun(runId: string): Promise<{ prepared: number; issued: number }> {
    let prepared = 0;
    let issued = 0;

    try {
      const jobs = await reportRepository.certifiableJobsOnRun(runId);
      const receives = new Map<string, boolean>();

      for (const job of jobs) {
        try {
          if (!receives.has(job.accountId)) {
            const account = await accountRepository.findById(job.accountId, { accountId: null });
            receives.set(job.accountId, account?.receivesCertificates ?? false);
          }
          if (receives.get(job.accountId) !== true) continue;

          const draft = await this.prepareCertificate(
            {
              scope: 'job',
              accountId: job.accountId,
              from: job.completedOn,
              to: job.completedOn,
              jobId: job.jobId,
            },
            SYSTEM_CALLER,
          );
          prepared += 1;

          // Issued as PlastaGo, which emails it to the account's certificate address.
          await this.issueCertificate(draft.id, SYSTEM_CALLER);
          issued += 1;
        } catch (error) {
          /*
           * Per job, not per run. One account that has been deleted, or one job
           * whose certificate the office prepared by hand a minute ago, must not
           * stop the other stops on the run getting theirs.
           */
          log.warn({ err: error, jobId: job.jobId, runId }, 'auto certificate skipped');
        }
      }

      if (prepared > 0) log.info({ runId, prepared, issued }, 'certificates issued from tip-off');
    } catch (error) {
      log.error({ err: error, runId }, 'auto certificate preparation failed');
    }

    return { prepared, issued };
  },
};

/**
 * The Pickup Volumes report for filters already scoped and checked — the
 * screen's, and the monthly email's (16 Nov), so the two cannot disagree.
 * Weights are whole kilograms, as Matt's sheet prints them; areas keep two
 * decimals.
 */
export async function buildPickupVolumeReport(
  filters: PickupVolumeFilters,
  /** Whose kg it shows and adds up (7 Dec) — a customer's own, see `weightShownTo`. */
  shown: WeightShown = 'every',
): Promise<PickupVolumeReport> {
  const report = await reportRepository.pickupVolumes(filters, shown);
  const kg = (value: number) => Math.round(value);

  return {
    filters,
    rows: report.rows.map((row) => ({
      ...row,
      areaM2: row.areaM2 === null ? null : round2(row.areaM2),
      weightKg: row.weightKg === null ? null : kg(row.weightKg),
    })),
    truncated: report.truncated,
    byDay: report.byDay.map((day) => ({ ...day, weightKg: kg(day.weightKg) })),
    byZone: report.byZone.map((zone) => ({ ...zone, weightKg: kg(zone.weightKg) })),
    totalJobs: report.totalJobs,
    totalAreaM2: round2(report.totalAreaM2),
    totalWeightKg: report.totalWeightKg === null ? null : kg(report.totalWeightKg),
  };
}

/**
 * The caller the automatic path acts as.
 *
 * Not a real user, and deliberately visible as such: a draft prepared by the
 * system should not carry an office worker's name, because none of them made
 * the decision. Whoever presses Issue is the name that reaches the document.
 */
const SYSTEM_CALLER: Caller = {
  userId: 'system',
  name: 'PlastaGo',
  roles: ['super-admin'],
  accountId: null,
};

/**
 * Render if needed, store, and email each recipient. Returns the addresses it reached.
 *
 * ⚠️ Swallows its own failures. Both callers have already written a state
 * change the office has been told about, and neither can be undone by a mail
 * server being down.
 */
async function deliver(certificate: Certificate, recipients: readonly string[]): Promise<string[]> {
  const sent: string[] = [];
  try {
    /*
     * The PDF is rendered and stored FIRST, whoever it is going to — a
     * portal-only customer downloads exactly this file, and so does everybody
     * it is emailed to.
     */
    const context = await certificateRenderService.context();
    const pdf = await certificateRenderService.bytesForSending(certificate, context);

    if (recipients.length === 0) {
      log.info({ certificateId: certificate.id }, 'certificate not emailed — portal only');
      return sent;
    }

    /*
     * One email per address, not one with them all in "To": a compliance team
     * forwarding theirs into a submission should not be forwarding the site
     * manager's address with it — and one bounced address must not stop the
     * rest. Matt, 31:04: no address means no email, never a fallback to
     * accounts payable, where a sustainability document goes to be ignored.
     */
    const notice = {
      accountName: certificate.accountName,
      reference: certificate.reference,
      kgDiverted: certificate.kgDiverted,
      areaM2: certificate.areaM2,
      siteName: certificate.siteName,
      jobNumber: certificate.jobNumber,
    };
    for (const to of recipients) {
      try {
        const email = buildCertificateEmail(to, notice, pdf);
        // Switched off under Settings → Email templates (Matt, 16 Nov): the
        // certificate is still issued and stored — only the email is not sent.
        if (email.switchedOff) {
          log.info({ certificateId: certificate.id }, 'certificate email switched off — not sent');
          break;
        }
        await getMailer().send(email);
        sent.push(to);
      } catch (error) {
        log.error({ err: error, certificateId: certificate.id, to }, 'certificate email failed');
      }
    }

    log.info({ certificateId: certificate.id, sent: sent.length }, 'certificate emailed');
    return sent;
  } catch (error) {
    log.error({ err: error, certificateId: certificate.id }, 'certificate delivery failed');
    return sent;
  }
}

/**
 * Who a certificate is emailed to when it is ISSUED (Matt, 2 Nov): the
 * customer's list, if they receive certificates and have them emailed —
 * nobody otherwise. Before 2 Nov an office-issued certificate went to the
 * address even when "Receives certificates" was off; it no longer does.
 */
function recipientsAtIssue(
  account: Pick<
    Account,
    'receivesCertificates' | 'certificateDelivery' | 'certificateEmails'
  > | null,
): string[] {
  if (!account?.receivesCertificates || account.certificateDelivery !== 'email') return [];
  return account.certificateEmails;
}

/* ── Whose kg a reader sees (7 Dec) ──────────────────────────────────────── */

/**
 * The office sees every kg. A customer sees their own account's rule — and a
 * customer whose account cannot be read sees only per-kg jobs': fail closed.
 */
async function weightShownToCaller(caller: Caller): Promise<WeightShown> {
  if (!isCustomer(caller)) return 'every';
  if (!caller.accountId) return 'per-kg';
  const account = await accountRepository.findById(caller.accountId, {
    accountId: caller.accountId,
  });
  return weightShownTo(account?.captureMode);
}

/* ── Access and validation ───────────────────────────────────────────────── */

function isCustomer(caller: Caller): boolean {
  return caller.roles.some((role) => CUSTOMER_ROLES.has(role));
}

/** Non-null narrows certificate reads to one account. */
function scopeAccount(caller: Caller): string | null {
  if (!isCustomer(caller)) return null;
  // Fail closed: a customer session with no account sees nothing, never all.
  return caller.accountId ?? '000000000000000000000000';
}

/**
 * Forces a customer's own account onto the filters.
 *
 * A customer reaching a report must not be able to widen it by supplying
 * somebody else's account id — or none at all, which would be everybody's.
 */
function scopeFilters(filters: ReportFilters, caller: Caller): ReportFilters {
  if (!isCustomer(caller)) return filters;
  return { ...filters, accountId: caller.accountId ?? '000000000000000000000000' };
}

/**
 * Refuses a range that is backwards or absurd.
 *
 * The cap is not arbitrary: an unbounded range is how one request aggregates
 * every job PlastaGo has ever done, and the office's real questions are months
 * and quarters.
 */
function assertRange(filters: Pick<ReportFilters, 'from' | 'to'>): void {
  if (filters.from > filters.to) {
    throw AppError.validation('The period ends before it starts', [
      { path: 'to', message: 'Choose an end date on or after the start date' },
    ]);
  }

  const days =
    (Date.parse(`${filters.to}T00:00:00Z`) - Date.parse(`${filters.from}T00:00:00Z`)) / 86_400_000;

  if (!Number.isFinite(days)) {
    throw AppError.validation('That is not a valid date range', [
      { path: 'from', message: 'Choose dates from the calendar' },
    ]);
  }

  if (days > 366 * 3) {
    throw AppError.validation('That range is too long', [
      { path: 'from', message: 'Reports cover up to three years at a time' },
    ]);
  }
}

function assertReader(caller: Caller): void {
  // A customer reading their own is handled by the portal; this is the office.
  if (isCustomer(caller)) return;

  if (!caller.roles.some((role) => REPORT_ROLES.has(role))) {
    throw AppError.forbidden('Reports are for office staff');
  }
}

function assertFinancial(caller: Caller): void {
  if (!caller.roles.some((role) => FINANCIAL_ROLES.has(role))) {
    // Margin is not something a customer or an allocator sees.
    throw AppError.forbidden('The financial summary is for operations and super-admins');
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

/**
 * The certificate a set of pickups gets (Matt, 16 Nov): the customer's choice
 * (24 Nov) — but kg only whenever a pickup it covers has no m² (a hook bin, a
 * fixed-price order), because an m² total that leaves some pickups out would
 * not be true of the kilograms printed beside it.
 */
function certificateTypeFor(chosen: CertificateType, everyPickupHasArea: boolean): CertificateType {
  return chosen === 'm2-and-kg' && everyPickupHasArea ? 'm2-and-kg' : 'kg-only';
}

/** Tries at a free certificate number before giving up — see `prepareCertificate`. */
const REFERENCE_ATTEMPTS = 3;

/**
 * `CERT-2026-0042` — readable off a printed page by an auditor.
 *
 * No "PG" since 30 Nov: a certificate can be issued under any brand (6 Nov),
 * so the number should not name one. Certificates already issued keep their
 * `PG-CERT-…` number, and the count carries on from them.
 *
 * The year is Sydney's, not the server's: on a UTC server, a certificate
 * prepared on the morning of 1 January in Sydney would otherwise be numbered
 * in the year that had just ended.
 */
async function nextReference(): Promise<string> {
  const year = Number(todayInSydney().slice(0, 4));
  const next = await reportRepository.nextReferenceNumber(year);
  return `CERT-${String(year)}-${String(next).padStart(4, '0')}`;
}

/** One decimal place. Areas and weights are measurements, not currency. */
function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Two decimal places — the m² on Matt's Pickup Volumes sheet (1059.40). */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The customer's own address on one line — "40 Darcy Road, Westmead 2145" —
 * or null where none is on file. What "ISSUED TO" prints (2 Nov). Exported for
 * `certificate.migration`, which fills it in on drafts prepared before then.
 */
export function addressOf(
  account: Pick<Account, 'addressLine' | 'suburb' | 'postcode'>,
): string | null {
  const town = [account.suburb, account.postcode]
    .filter((part) => (part ?? '').trim() !== '')
    .join(' ');
  return (
    [account.addressLine, town].filter((part) => (part ?? '').trim() !== '').join(', ') || null
  );
}
