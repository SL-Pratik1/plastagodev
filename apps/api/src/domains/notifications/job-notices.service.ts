import { chargeTypeName, normaliseMobile, type Job } from '@plastago/shared';
import { logger } from '../../lib/logger.js';
import {
  buildContaminationChargeEmail,
  buildExtraBagsChargeEmail,
  buildJobBookedEmail,
  buildJobBookedSms,
  buildJobCancelledEmail,
  buildJobCancelledSms,
  buildJobCompletedEmail,
  buildJobCompletedSms,
  buildJobEnRouteEmail,
  buildJobEnRouteSms,
  buildJobFutileEmail,
  buildJobFutileSms,
  buildJobMessageToCustomerEmail,
  buildJobMessageToOfficeEmail,
  buildJobMovedEmail,
  buildJobMovedSms,
  buildReadinessEmail,
  buildReadinessSms,
} from '../../integrations/notice-messages.js';
import { accountRepository } from '../accounts/account.repository.js';
import { customerSeesWeight } from '../driver/weight-readings.js';
import { jobRepository } from '../jobs/job.repository.js';
import { photoLinkService } from '../photo-links/photo-link.service.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { notificationService } from './notification.service.js';
import {
  outboundService,
  type NoticeRecipient,
  type NoticeRequest,
  type NoticeResult,
} from './outbound.service.js';

const log = logger.child({ module: 'job-notices' });

/**
 * What the customer is told about their pickup (M8.1 · M8.2 · M8.3).
 *
 * ── Why this is one module and not a call in each service ──────────────────
 * The three moments that matter — booked, on the way, complete — are raised
 * from three different places: the office or the portal books it, the driver's
 * phone moves it, and the driver's phone closes it. Written inline, each would
 * grow its own idea of who the recipient is and what the message says, and the
 * supervisor would get three messages in three different voices about the same
 * job.
 *
 * ── Who gets told ─────────────────────────────────────────────────────────
 * The SITE contact on the job first. Matt, 14:16: the site contact is *"often
 * the builder's supervisor, who has no login here"* — which is exactly why
 * these go out as messages rather than only appearing in the portal. The portal
 * notification goes up alongside for the people who do have logins — and only
 * those who can open the pickup: the account's administrators and the
 * supervisor who booked it (`notificationService.notifyJobAudience`).
 *
 * Every customer contact ticked "Pickup emails" gets an email copy too, and
 * stands in for the site contact on a job that has none (Matt, 7 Dec). See
 * `pickupAudience`.
 *
 * ⚠️ Every function here is best-effort and never throws. A booking, a status
 * update from a phone on a building site, and a completed job are all things
 * that must stand whether or not a message got out.
 */

/**
 * The job fields a notice needs. Anything wider is not this module's business.
 *
 * Deliberately narrow so the reminder sweep can read a light projection instead
 * of assembling a whole `Job` — charges, events, photos and comments included —
 * for every site it wants to text.
 */
export type NoticeJob = Pick<
  Job,
  | 'id'
  | 'jobNumber'
  | 'siteName'
  | 'accountId'
  | 'accountName'
  | 'targetDate'
  | 'siteContactEmail'
  | 'siteContactMobile'
  // Who, besides the administrators, may see it in the portal — and so be told.
  | 'bookedByUserId'
> & {
  /**
   * The customer's ready date. Optional only so a caller holding an older,
   * narrower projection still compiles; every real read carries it, and the
   * booking notice then says "ready from X, collected by Y".
   */
  readyDate?: string;
};

/** A new post on a pickup's customer thread (M2.11). */
export interface PostedMessage {
  commentId: string;
  jobId: string;
  jobNumber: number;
  siteName: string;
  accountId: string;
  accountName: string;
  bookedByUserId: string | null;
  author: string;
  body: string;
  /** Written in the portal. False when the office wrote it. */
  fromCustomer: boolean;
}

/** What a completion summary adds: what was actually taken away. */
type CompletedJob = NoticeJob &
  Pick<
    Job,
    | 'expectedAreaM2'
    | 'recoveredWeightKg'
    | 'weightPriced'
    | 'bagCount'
    | 'collectedBagCount'
    | 'photos'
  >;

/**
 * Runs a notice and swallows whatever it throws.
 *
 * ── Why this wrapper exists at all ────────────────────────────────────────
 * `outboundService` already refuses to throw, but the portal raise beside it
 * and the job read before it can. Without this, a driver standing on a site
 * with one bar of signal could be told their completed job failed — after it
 * had been written, and after the invoice it feeds had become raisable. The
 * message is the least important thing in that transaction.
 */
async function quietly(event: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log.error({ err: error, event }, 'notice failed');
  }
}

export const jobNotices = {
  /** M8.1 — "your pickup is booked". */
  async booked(job: NoticeJob): Promise<void> {
    return quietly('job-booked', async () => {
      const context = contextFor(job);

      await sendPickupNotice(job, {
        event: 'job-booked',
        subjectKey: `job-booked:${job.id}`,
        email: (to) => buildJobBookedEmail(to, context),
        sms: (to) => buildJobBookedSms(to, context),
        accountId: job.accountId,
        jobId: job.id,
      });

      await notificationService.notifyJobAudience({
        accountId: job.accountId,
        bookedByUserId: job.bookedByUserId ?? null,
        category: 'queue',
        // `info`: there is nothing to do about a booking that is going to plan.
        severity: 'info',
        title: `Pickup booked — ${job.siteName}`,
        /*
         * Both dates, as the SMS and email give them. `when` alone is the
         * collect-BY date, so a pickup asked for on the 6th read "booked for the
         * 13th" — a week later than the supervisor asked for.
         */
        body:
          context.readyFrom && context.readyFrom !== context.when
            ? `Job #${String(job.jobNumber)}: ready from ${context.readyFrom}, collected by ${context.when}.`
            : `Job #${String(job.jobNumber)} is booked for ${context.when}.`,
        href: `/portal/jobs/${job.id}`,
        subjectKey: `job-booked:${job.id}`,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    });
  },

  /**
   * M8.1 — "the driver is on the way".
   *
   * Takes an id rather than a job because the driver app's own read model does
   * not carry the site contact: the phone is told about the stop, not about who
   * to email. Loading the job here keeps that seam intact.
   */
  async enRoute(jobId: string): Promise<void> {
    return quietly('job-en-route', async () => {
      const job = await loadJob(jobId, 'en-route');
      if (!job) return;

      const context = contextFor(job);

      await sendPickupNotice(job, {
        event: 'job-en-route',
        subjectKey: `job-en-route:${job.id}`,
        email: (to) => buildJobEnRouteEmail(to, context),
        sms: (to) => buildJobEnRouteSms(to, context),
        accountId: job.accountId,
        jobId: job.id,
      });
    });
  },

  /** M8.2 · F24 — "it is done, and here is what we took". */
  async completed(jobId: string): Promise<void> {
    return quietly('job-completed', async () => {
      const job = await loadJob(jobId, 'completed');
      if (!job) return;

      /*
       * The kg only for a customer who is shown it (7 Dec) — every bagged job
       * is weighed now, m²-only accounts included. See `customerSeesWeight`.
       * An account that cannot be read shows kg only on a per-kg job.
       */
      const account = await accountRepository.findById(job.accountId, { accountId: null });

      const context = {
        ...contextFor(job),
        areaM2: job.expectedAreaM2,
        weightKg: customerSeesWeight(account?.captureMode, job.weightPriced)
          ? job.recoveredWeightKg
          : null,
        /*
         * What the driver actually took, not what the order allowed for — this
         * email says "Recovered". Falls back to the allowance for a job saved
         * before the two were told apart, where it was the same field.
         */
        bagCount: job.collectedBagCount ?? job.bagCount,
        photoCount: job.photos.length,
      };

      await sendPickupNotice(job, {
        event: 'job-completed',
        subjectKey: `job-completed:${job.id}`,
        email: (to) => buildJobCompletedEmail(to, context),
        sms: (to) => buildJobCompletedSms(to, context),
        accountId: job.accountId,
        jobId: job.id,
      });

      await notificationService.notifyJobAudience({
        accountId: job.accountId,
        bookedByUserId: job.bookedByUserId ?? null,
        category: 'queue',
        severity: 'info',
        title: `Pickup complete — ${job.siteName}`,
        body:
          job.expectedAreaM2 === null
            ? `Job #${String(job.jobNumber)} is complete. ${String(job.photos.length)} site photos.`
            : `Job #${String(job.jobNumber)} is complete — ${String(job.expectedAreaM2)} m². ${String(job.photos.length)} site photos.`,
        href: `/portal/jobs/${job.id}`,
        subjectKey: `job-completed:${job.id}`,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    });
  },

  /**
   * M8.3 — "is the site ready for tomorrow?"
   *
   * Returns the outcome because the sweep that calls it counts what went out;
   * everything else here is fire-and-forget.
   */
  async readinessReminder(job: NoticeJob & { runDate: string }): Promise<'sent' | 'skipped'> {
    // `when` is the RUN's day — the day the truck is coming — not the deadline.
    const context = { ...contextFor(job), when: formatDay(job.runDate), jobId: job.id };

    const result = await sendPickupNotice(job, {
      event: 'pickup-reminder',
      // Keyed on the truck's DATE as well as the job: a job moved to another
      // run is a new ask, and the once-only guard must not silence it because
      // one went out for a day that has since changed.
      subjectKey: `pickup-reminder:${job.id}:${job.runDate}`,
      // The site's own question ("ready for tomorrow?"), so no copies: a
      // project manager ticked "Pickup emails" is not the one clearing the pile.
      copies: false,
      email: (to) => buildReadinessEmail(to, context),
      sms: (to) => buildReadinessSms(to, context),
      accountId: job.accountId,
      jobId: job.id,
    });

    if (result.outcome === 'sent') {
      await notificationService.notifyJobAudience({
        accountId: job.accountId,
        bookedByUserId: job.bookedByUserId ?? null,
        category: 'queue',
        // `action` — this one genuinely asks the customer to do something, and
        // ignoring it is what produces a futile pickup and a $120 charge.
        severity: 'action',
        title: `Ready for tomorrow? ${job.siteName}`,
        body: `Job #${String(job.jobNumber)} is booked for ${context.when}. If the site will not be ready, move the date.`,
        href: `/portal/jobs/${job.id}`,
        subjectKey: `pickup-reminder:${job.id}:${job.runDate}`,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    }

    return result.outcome === 'sent' ? 'sent' : 'skipped';
  },

  /**
   * M2.6 — "we could not collect today", the day it happens.
   *
   * Keyed on the job: a phone replaying the futile report cannot text the site
   * twice. `reason` is already in words ("Site not ready"); no fee is named —
   * see `buildJobFutileEmail`.
   */
  /**
   * Matt, 16 Nov: "Contamination Charge Email, Additional Bag email" — sent
   * when the office APPROVES the charge, once per charge (keyed on it).
   * Never throws: the approval is already committed.
   */
  async chargesApproved(jobIds: readonly string[], chargeIds: readonly string[]): Promise<void> {
    const wanted = new Set(chargeIds);
    for (const jobId of jobIds) {
      await quietly('charge-email', async () => {
        const job = await loadJobWithCharges(jobId);
        if (!job) return;
        for (const charge of job.charges) {
          if (wanted.has(charge.id)) await sendChargeEmail(job, charge.id, false);
        }
      });
    }
  },

  /**
   * "Resend" from the job's charges (Matt, 16 Nov: "an option to resend …
   * additional charge job notifications"). Null when the charge has no email —
   * not approved, or not a contamination or extra-bags charge.
   */
  async resendChargeEmail(jobId: string, chargeId: string): Promise<NoticeResult | null> {
    const job = await loadJobWithCharges(jobId);
    if (!job) return null;
    return sendChargeEmail(job, chargeId, true);
  },

  async futile(jobId: string, reason: string): Promise<void> {
    return quietly('job-futile', async () => {
      const job = await loadJob(jobId, 'futile');
      if (!job) return;

      const context = { ...contextFor(job), jobId: job.id, reason };

      await sendPickupNotice(job, {
        event: 'job-futile',
        subjectKey: `job-futile:${job.id}`,
        email: (to) => buildJobFutileEmail(to, context),
        sms: (to) => buildJobFutileSms(to, context),
        accountId: job.accountId,
        jobId: job.id,
      });

      await notificationService.notifyJobAudience({
        accountId: job.accountId,
        bookedByUserId: job.bookedByUserId ?? null,
        category: 'queue',
        // `action`: somebody on their side has to get the site ready and rebook.
        severity: 'action',
        title: `Pickup not collected — ${job.siteName}`,
        body: `Job #${String(job.jobNumber)}: ${reason}. The office will be in touch to book a new day.`,
        href: `/portal/jobs/${job.id}`,
        subjectKey: `job-futile:${job.id}`,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    });
  },

  /**
   * M2.4 — "your pickup has been cancelled".
   *
   * Whoever cancelled it — the office, or the builder's own call-up email —
   * the site contact is still holding a "pickup booked" message, and without
   * this they keep the pile back for a truck that is never coming.
   */
  async cancelled(jobId: string): Promise<void> {
    return quietly('job-cancelled', async () => {
      const job = await loadJob(jobId, 'cancelled');
      if (!job) return;

      const context = contextFor(job);

      await sendPickupNotice(job, {
        event: 'job-cancelled',
        subjectKey: `job-cancelled:${job.id}`,
        email: (to) => buildJobCancelledEmail(to, context),
        sms: (to) => buildJobCancelledSms(to, context),
        accountId: job.accountId,
        jobId: job.id,
      });

      await notificationService.notifyJobAudience({
        accountId: job.accountId,
        bookedByUserId: job.bookedByUserId ?? null,
        category: 'queue',
        severity: 'info',
        title: `Pickup cancelled — ${job.siteName}`,
        body: `Job #${String(job.jobNumber)} has been cancelled. Nobody will come to the site for it.`,
        href: `/portal/jobs/${job.id}`,
        subjectKey: `job-cancelled:${job.id}`,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    });
  },

  /**
   * M2.4a — "your pickup has a new date".
   *
   * Keyed on the new ready date: each move is news, while the same move
   * arriving twice (a call-up email reprocessed) is not.
   */
  async moved(jobId: string): Promise<void> {
    return quietly('job-moved', async () => {
      const job = await loadJob(jobId, 'moved');
      if (!job) return;

      const context = { ...contextFor(job), jobId: job.id };
      const readyDate = job.readyDate ?? job.targetDate;
      const subjectKey = `job-moved:${job.id}:${readyDate}`;

      await sendPickupNotice(job, {
        event: 'job-moved',
        subjectKey,
        email: (to) => buildJobMovedEmail(to, context),
        sms: (to) => buildJobMovedSms(to, context),
        accountId: job.accountId,
        jobId: job.id,
      });

      await notificationService.notifyJobAudience({
        accountId: job.accountId,
        bookedByUserId: job.bookedByUserId ?? null,
        category: 'queue',
        severity: 'info',
        title: `Pickup date changed — ${job.siteName}`,
        body: `Job #${String(job.jobNumber)}: ready from ${formatDay(readyDate)}, collected by ${context.when}.`,
        href: `/portal/jobs/${job.id}`,
        subjectKey,
        jobId: job.id,
        jobNumber: job.jobNumber,
      });
    });
  },

  /**
   * M2.11 — a new message on a pickup's customer thread.
   *
   * ── Each side is told when the other writes ───────────────────────────────
   * An office message goes to the people who can see the pickup; a customer's
   * reply goes to the office. Both get the bell AND an email: the customer
   * because they rarely have the portal open, the office because a reply is
   * somebody waiting on an answer.
   *
   * The email goes to exactly the people the bell reached, and only where they
   * have an address — a supervisor who signs in by SMS has the bell. There is
   * no SMS form: a message does not fit one segment, and an SMS per message
   * would be billed on every reply.
   *
   * Keyed on the COMMENT, not the job: every message is new, and one read
   * notification must not hide the next one on the same pickup.
   */
  async messagePosted(message: PostedMessage): Promise<void> {
    return quietly('job-message', async () => {
      const subjectKey = `job-comment:${message.commentId}`;
      const preview = previewOf(message.body);
      const context = {
        jobId: message.jobId,
        jobNumber: message.jobNumber,
        siteName: message.siteName,
        accountName: message.accountName,
        author: message.author,
        body: message.body,
      };

      const recipients = message.fromCustomer
        ? await notificationService.notifyOffice({
            category: 'message',
            severity: 'action',
            title: `Message from ${message.accountName} — #${String(message.jobNumber)}`,
            body: `${message.author}: ${preview}`,
            // Straight to the customer thread, not the job's overview.
            href: `/admin/jobs/${message.jobId}?tab=comments&thread=customer`,
            subjectKey,
            jobId: message.jobId,
            jobNumber: message.jobNumber,
          })
        : await notificationService.notifyJobAudience({
            accountId: message.accountId,
            bookedByUserId: message.bookedByUserId,
            category: 'message',
            severity: 'action',
            title: `New message about pickup #${String(message.jobNumber)}`,
            body: `${message.siteName}: ${preview}`,
            href: `/portal/jobs/${message.jobId}#messages`,
            subjectKey,
            jobId: message.jobId,
            jobNumber: message.jobNumber,
          });

      await Promise.all(
        recipients
          .filter((recipient) => recipient.email !== null)
          .map((recipient) =>
            outboundService.send({
              event: message.fromCustomer ? 'job-message-to-office' : 'job-message-to-customer',
              // Per person: each is their own row in the log, sent once.
              subjectKey: `${subjectKey}:${recipient.id}`,
              recipient: { email: recipient.email, mobile: null },
              email: (to) =>
                message.fromCustomer
                  ? buildJobMessageToOfficeEmail(to, context)
                  : buildJobMessageToCustomerEmail(to, context),
              accountId: message.accountId,
              jobId: message.jobId,
            }),
          ),
      );
    });
  },
};

/* ── Helpers ─────────────────────────────────────────────────────────────── */

/** The charges that have an email of their own (Matt, 16 Nov). */
export const EMAILED_CHARGE_CODES: ReadonlySet<string> = new Set(['contamination', 'extra-bags']);

/** One approved contamination or extra-bags charge, emailed. Null when it has no email. */
async function sendChargeEmail(
  job: Job,
  chargeId: string,
  force: boolean,
): Promise<NoticeResult | null> {
  const charge = job.charges.find((candidate) => candidate.id === chargeId);
  if (!charge || charge.approvalState !== 'approved' || !EMAILED_CHARGE_CODES.has(charge.code)) {
    return null;
  }

  /*
   * The charge type's name as the office has it in Settings (27 Nov: Matt
   * renames types). NOT the charge's own line: that can be a long description
   * — "Contamination — mixed construction waste including timber offcuts…" —
   * and it would become the subject.
   */
  const type = await settingsRepository.findAdditionalService(charge.code);
  const context = {
    jobNumber: job.jobNumber,
    siteName: job.siteName,
    accountName: job.accountName,
    chargeName: type?.label ?? chargeTypeName(charge.code),
    quantity: charge.quantity,
    unitRate: charge.unitRate,
    amount: charge.amount,
    note: charge.note ?? null,
    photosUrl: await photoLinkService.urlForJob(job.id),
  };
  const build =
    charge.code === 'contamination' ? buildContaminationChargeEmail : buildExtraBagsChargeEmail;

  /*
   * A pickup email like the others (Matt, 7 Dec): the job's site contact and
   * every contact ticked "Pickup emails". Email only — it has no SMS form, so a
   * site contact with only a mobile is reached through the ticked contacts.
   * It used to fall back to the ACCOUNTS contact, which is the wrong desk.
   */
  return sendPickupNotice(job, {
    event: `${charge.code}-charge`,
    subjectKey: `charge-email:${charge.id}`,
    email: (to) => build(to, context),
    accountId: job.accountId,
    jobId: job.id,
    force,
  });
}

/** The whole job, charges included — for the charge emails. Unscoped: the system telling a customer. */
async function loadJobWithCharges(jobId: string): Promise<Job | null> {
  const job = await jobRepository.findById(jobId, {
    accountId: null,
    bookedByUserId: null,
    driverId: null,
  });
  if (!job)
    log.warn(
      { jobId, event: 'charge-email' },
      'job vanished before its charge email could be sent',
    );
  return job;
}

async function loadJob(jobId: string, event: string): Promise<CompletedJob | null> {
  // `accountId: null` — an unscoped read. This is the system telling a customer
  // about their own job, not one customer reading another's.
  const job = await jobRepository.findById(jobId, {
    accountId: null,
    bookedByUserId: null,
    driverId: null,
  });

  if (!job) log.warn({ jobId, event }, 'job vanished before its notice could be sent');
  return job;
}

/**
 * Who a pickup email reaches (Matt, 7 Dec: *"pickup emails to site contacts,
 * with editable recipients"*).
 *
 * ── The main recipient: the person standing on the site ───────────────────
 * The site contact typed on the job (the office can change it after booking),
 * by email or SMS — the mobile is what reaches a supervisor with no email,
 * which on a building site is most of them. With no site contact on the job,
 * the first customer contact ticked "Pickup emails" takes its place, so a job
 * booked without one still tells somebody.
 *
 * ── The copies: everyone else ticked "Pickup emails" ──────────────────────
 * One email each (never an SMS), skipping an address that already has it and
 * anyone who switched email off in the portal.
 *
 * ⚠️ Nobody ticked only for invoices is ever chosen. This used to fall back to
 * ANY contact, so the accounts person got "your driver is on the way" — the
 * wrong place Matt said stops him using the system.
 *
 * ── Why the contact's preferences travel with it (M8.4) ────────────────────
 * A customer who switched a channel off in the portal is not sent on it. A
 * ticked contact who switched every channel off is passed over for one who has
 * not; if nobody is left, the first one is returned WITH its preferences, so
 * the send log says "turned off" rather than "no email or mobile on file".
 */
export async function pickupAudience(job: NoticeJob): Promise<PickupAudience> {
  const onJob = Boolean(job.siteContactEmail || job.siteContactMobile);

  /*
   * ⚠️ A failed read must not cost the site its notice. Where the job names who
   * to tell, the account only adds switches and copies, so losing it means "no
   * preference known, no copies" — which still sends to the site.
   */
  const contacts = await accountRepository
    .findById(job.accountId, { accountId: null })
    .then((account) => account?.contacts ?? [])
    .catch((error: unknown) => {
      if (!onJob) throw error;
      log.warn({ err: error, jobId: job.id }, 'contacts unavailable — sending to the site only');
      return [];
    });

  const ticked = contacts.filter((contact) => contact.receivesPickupEmails);

  let primary: NoticeRecipient = { email: null, mobile: null };
  let others = ticked;

  if (onJob) {
    primary = {
      email: job.siteContactEmail,
      mobile: job.siteContactMobile,
      ...preferencesFor(contacts, job.siteContactEmail, job.siteContactMobile),
    };
  } else {
    const allowed = (contact: (typeof ticked)[number]) =>
      (contact.email !== null && contact.notifyByEmail !== false) ||
      (contact.mobile !== null && contact.notifyBySms !== false);
    const stand =
      ticked.find(allowed) ?? ticked.find((contact) => contact.email ?? contact.mobile);

    if (stand) {
      primary = {
        email: stand.email,
        mobile: stand.mobile,
        notifyByEmail: stand.notifyByEmail,
        notifyBySms: stand.notifyBySms,
      };
      others = ticked.filter((contact) => contact.id !== stand.id);
    }
  }

  const reached = new Set<string>();
  if (primary.email) reached.add(primary.email.trim().toLowerCase());

  const copies: PickupAudience['copies'] = [];
  for (const contact of others) {
    const email = contact.email?.trim().toLowerCase();
    if (!email || reached.has(email) || contact.notifyByEmail === false) continue;
    reached.add(email);
    copies.push({ contactId: contact.id, email });
  }

  return { primary, copies };
}

/** See `pickupAudience`. */
export interface PickupAudience {
  /** The job's site contact — or, with none, the first contact ticked "Pickup emails". */
  primary: NoticeRecipient;
  /** Every other contact ticked "Pickup emails", each sent an email copy. */
  copies: Array<{ contactId: string; email: string }>;
}

/**
 * Send one pickup email to its whole audience: the main recipient as before,
 * then an email copy to each ticked contact.
 *
 * Each copy has its own once-only key (`…:copy:<contact>`), so a resend or a
 * retried sweep cannot double anyone's inbox, and each is its own row in the
 * send log. Returns the main recipient's result — or, when that did not go
 * (a site contact with only a mobile, on an email-only message), the first
 * copy that did, so "Resend email" names somebody it reached.
 */
async function sendPickupNotice(
  job: NoticeJob,
  request: Omit<NoticeRequest, 'recipient'> & { copies?: boolean },
): Promise<NoticeResult> {
  const { copies: withCopies = true, ...notice } = request;
  const audience = await pickupAudience(job);

  const result = await outboundService.send({
    ...notice,
    recipient: audience.primary,
    accountId: notice.accountId ?? job.accountId,
    jobId: notice.jobId ?? job.id,
  });
  if (!withCopies) return result;

  let firstCopySent: NoticeResult | null = null;
  for (const copy of audience.copies) {
    const sent = await outboundService.send({
      ...notice,
      sms: undefined,
      subjectKey: `${notice.subjectKey}:copy:${copy.contactId}`,
      recipient: { email: copy.email, mobile: null },
      accountId: notice.accountId ?? job.accountId,
      jobId: notice.jobId ?? job.id,
    });
    if (!firstCopySent && sent.outcome === 'sent') firstCopySent = sent;
  }

  return result.outcome === 'sent' || result.outcome === 'duplicate'
    ? result
    : (firstCopySent ?? result);
}

/**
 * The preferences that apply to a site contact typed onto the job.
 *
 * ⚠️ Per ADDRESS, not per person. A contact's "SMS off" says nothing about a
 * mobile they never gave us — every accounts contact is created with SMS off
 * and no mobile — so a preference is applied only to the address it was set
 * against. Without that, typing the AP clerk's email and the site's mobile onto
 * a job would silence the site.
 */
function preferencesFor(
  contacts: ReadonlyArray<{
    email: string | null;
    mobile: string | null;
    notifyByEmail: boolean;
    notifyBySms: boolean;
  }>,
  email: string | null,
  mobile: string | null,
): Pick<NoticeRecipient, 'notifyByEmail' | 'notifyBySms'> {
  const wantedEmail = email?.trim().toLowerCase() || null;
  const wantedMobile = mobile ? normaliseMobile(mobile) : null;

  const byEmail = wantedEmail
    ? contacts.find((contact) => contact.email?.trim().toLowerCase() === wantedEmail)
    : undefined;
  const bySms = wantedMobile
    ? contacts.find((contact) => contact.mobile && normaliseMobile(contact.mobile) === wantedMobile)
    : undefined;

  return {
    ...(byEmail ? { notifyByEmail: byEmail.notifyByEmail } : {}),
    ...(bySms ? { notifyBySms: bySms.notifyBySms } : {}),
  };
}

/**
 * The start of a message, for a notification line.
 *
 * Whitespace collapsed so a message typed with line breaks still reads as one
 * line in the inbox; cut at a word where possible.
 */
export function previewOf(body: string, limit = 140): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length <= limit) return flat;

  const cut = flat.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function contextFor(job: NoticeJob) {
  return {
    jobNumber: job.jobNumber,
    siteName: job.siteName,
    // The date we collect BY. A readiness reminder overrides it with the run's day.
    when: formatDay(job.targetDate),
    // The date it is ready FROM — without it the deadline read as the truck's day.
    readyFrom: job.readyDate ? formatDay(job.readyDate) : undefined,
    accountName: job.accountName,
  };
}

/**
 * "Tue 12 Sept" — a date a person can act on.
 *
 * ⚠️ Formatted in Sydney, deliberately. An ISO date rendered in UTC is a day
 * out for anything booked in the evening, and a reminder naming the wrong day
 * is worse than none. See `lib/business-day.ts` for the same rule on the
 * reading side.
 */
export function formatDay(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00+10:00`);

  return date.toLocaleDateString('en-AU', {
    timeZone: 'Australia/Sydney',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}
