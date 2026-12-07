import { ROLE_LABELS, ROLE_SURFACE, type Role, type Surface } from '@plastago/shared';
import { env, publicUrlFor } from '../config/env.js';
import { renderTemplate } from './email-templates/render.js';
import type { OutboundEmail, OutboundSms } from './messaging.js';
import { fitsOneSms, smsSafe } from './sms-templates/gsm.js';
import { editedSms } from './sms-templates/render.js';
import { isSmsSwitchedOff } from './sms-templates/send-settings.js';

/**
 * The words people receive from PlastaGo, other than a sign-in code.
 *
 * Kept beside `otp-messages.ts` and away from every service for the same
 * reason: this is copy. It gets revised by whoever is writing to customers that
 * week, and it must be reviewable without reading a state machine.
 *
 * ── The rules these messages follow ───────────────────────────────────────
 *  1. **Say who it is from and why it arrived.** An unexplained message from a
 *     company you deal with is indistinguishable from a scam.
 *  2. **One action, named.** Every message has at most one thing to do, and the
 *     link goes to the screen that does it — never to a generic home page.
 *  3. **Never carry a code or a token.** A link here opens a page that asks the
 *     person to identify themselves; the code follows separately. That is what
 *     keeps a forwarded message harmless.
 *  4. **SMS is one segment.** 160 GSM-7 characters, so it arrives as one
 *     message and is billed once.
 */

/**
 * The sign-in screen — where every invitation points.
 *
 * ⚠️ Takes the recipient's SURFACE, because the surfaces are separate origins
 * (§6A.5) and each has its own sign-in screen. A driver sent to the console's
 * address would be bounced to theirs on arrival, which works but puts an extra
 * redirect and the wrong brand in front of somebody standing on a building
 * site; a supervisor sent there sees an office sign-in, which is the exact
 * thing Matt asked for the split to prevent (29:04).
 *
 * `ROLE_SURFACE` is the mapping when what you hold is a role.
 */
export function signInUrl(surface: Surface): string {
  return `${publicUrlFor(surface)}/auth/sign-in`;
}

/** The customer portal's origin — every `/portal/*` link below is built on it. */
function portal(): string {
  return publicUrlFor('portal');
}

/* ── One SMS, not three ──────────────────────────────────────────────────── */

/*
 * The alphabet rules live in `sms-templates/gsm.ts`, shared with the SMS
 * templates (5 Nov). `fitsOneSms` is re-exported because callers and tests
 * have always found it here.
 */
export { fitsOneSms };

/*
 * ── An edited SMS wins (Matt, 5 Nov) ────────────────────────────────────────
 * Every `build…Sms` below first asks `editedSms` for the Super Admin's own
 * wording. Only when there is none does it fall through to the built-in text
 * — which keeps its "shorten to fit one SMS" fallbacks. An edited text is sent
 * as written, and Settings shows how many SMS it comes to.
 */

/**
 * The first wording that fits one SMS.
 *
 * Candidates go longest first; the last one should be short enough to always
 * fit. A site name is the usual reason a message overflows, so the fallbacks
 * drop it and keep the job number, which is enough to find the job.
 */
function firstThatFits(candidates: readonly string[]): string {
  return candidates.find(fitsOneSms) ?? candidates[candidates.length - 1] ?? '';
}

export interface InviteContext {
  /** The invited person's name, for the greeting. */
  name: string;
  /** Who set the access up — a real name is what makes this message credible. */
  invitedBy: string;
  role: Role;
  /** The identifier they must enter to get a code. Theirs, not ours. */
  identifier: string;
}

/**
 * "You have been given access" (M1.5).
 *
 * ── Why the identifier is spelled out ─────────────────────────────────────
 * Because sign-in has no username field in the usual sense: the address the
 * account was created against is the ONLY one that will receive a code. A site
 * supervisor who tries their personal email gets the decoy response by design
 * (see `auth.service`), which is indistinguishable from "this product is
 * broken". Naming the identifier in the invitation removes that whole failure.
 */
export function buildInviteEmail(to: string, context: InviteContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('user-invite', {
      values: {
        name: context.name,
        invitedBy: context.invitedBy,
        role: ROLE_LABELS[context.role],
        identifier: context.identifier,
      },
      buttonUrl: signInUrl(ROLE_SURFACE[context.role]),
    }),
  };
}

/**
 * The same invitation, for somebody who has no email address.
 *
 * ⚠️ This is the ONLY route to a driver or a site supervisor. §9 makes them
 * SMS-first deliberately — *"a driver on a building site has no email to
 * check"* — so their invitation cannot be an email that is never opened.
 *
 * The link is the whole point: `13.2` calls for zero install friction, *"a site
 * supervisor receives an SMS with a link, taps it, logs in"*. It carries no
 * token, so a forwarded message grants nothing.
 */
export function buildInviteSms(to: string, context: InviteContext): OutboundSms {
  const edited = editedSms('user-invite', {
    name: context.name,
    invitedBy: context.invitedBy,
    role: ROLE_LABELS[context.role],
    signInLink: signInUrl(ROLE_SURFACE[context.role]),
  });
  if (edited !== null) return { to, body: edited };

  const brand = env.OTP_SENDER_NAME;

  return {
    to,
    body:
      `${brand}: ${context.invitedBy} has set up your access. ` +
      `Sign in at ${signInUrl(ROLE_SURFACE[context.role])} with this mobile — we text you a code. No password.`,
  };
}

/* ── Leads and onboarding (M5 · Journey A) ───────────────────────────────── */

export interface LeadAckContext {
  contactName: string;
  companyName: string;
}

/**
 * "We got your enquiry" (A.4).
 *
 * ── Why only for a website enquiry ────────────────────────────────────────
 * A lead the office typed up while the builder was on the phone has already
 * been acknowledged — by the person they were speaking to. Emailing them "we
 * will call you within one business day" after that call reads as though nobody
 * noticed they had already rung. So this is sent for `enquiry-form` leads,
 * where the enquiry went into a form and silence is the alternative.
 */
export function buildLeadAckEmail(to: string, context: LeadAckContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('lead-acknowledged', {
      values: { contactName: context.contactName, companyName: context.companyName },
    }),
  };
}

export interface WelcomeContext {
  contactName: string;
  legalName: string;
  /** Their account code — the number they quote when they ring the office. */
  customerCode: string;
}

/**
 * "Your account is open" (A.4).
 *
 * ── Why the customer code is in the message ───────────────────────────────
 * Because it is the handle every later conversation uses — on an invoice, on a
 * PO, and on the phone. Putting it in the first message they receive means it
 * is searchable in their own mailbox for the life of the relationship, rather
 * than being something they have to ring up and ask for.
 */
export function buildWelcomeEmail(to: string, context: WelcomeContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('account-welcome', {
      values: {
        contactName: context.contactName,
        legalName: context.legalName,
        customerCode: context.customerCode,
        email: to,
      },
      buttonUrl: signInUrl('portal'),
    }),
  };
}

/* ── Invoicing (M7.7) ────────────────────────────────────────────────────── */

export interface InvoiceNoticeContext {
  accountName: string;
  /**
   * As printed on the PDF — `PGA-104312`, prefix included.
   *
   * ⚠️ Formatted by the caller from the same render context as the attached
   * PDF. This used to be the bare number with `INV-` hardcoded in front, so the
   * email said INV-104312 while the PDF beneath it said PGA-104312 and asked
   * the customer to quote that as their payment reference.
   */
  invoiceNumber: string;
  totalIncGst: string;
  dueOn: string | null;
  paymentTermsDays: number;
  jobNumber: number | null;
  poNumber: string | null;
}

/**
 * "Your invoice is ready" (M7.7).
 *
 * ── Why this links to the portal instead of attaching a PDF ────────────────
 * Two reasons, one practical and one better than that. The practical one: the
 * mail interface carries no attachments today, and adding them touches the
 * Graph client, the storage layer and the queue that renders the document.
 *
 * The better one: an attachment is a copy that starts going out of date the
 * moment a credit note is raised against it, and an AP clerk chasing a
 * discrepancy is looking at whichever copy is in their inbox. The portal always
 * shows the current position, with the job and its photos behind it.
 *
 * The PO number is included when there is one because an invoice without the
 * builder's PO on it is rejected by their AP system (Matt, 9:56) — seeing it in
 * the covering email is how they know it will not be.
 */
export function buildInvoiceEmail(to: string, context: InvoiceNoticeContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('invoice', {
      values: {
        accountName: context.accountName,
        invoiceNumber: context.invoiceNumber,
        totalIncGst: context.totalIncGst,
        paymentTerms: context.dueOn
          ? `Due ${context.dueOn}`
          : `Payment terms ${String(context.paymentTermsDays)} days`,
        purchaseOrder: context.poNumber,
        jobNumber: context.jobNumber,
      },
      buttonUrl: `${portal()}/portal/invoices`,
    }),
    // It asks for a reply, so it comes from where replies are read.
    mailbox: 'accounts',
  };
}

/* ── Diversion certificates (M9.5 · F52) ─────────────────────────────────── */

export interface CertificateNoticeContext {
  accountName: string;
  reference: string;
  /** Whole kilograms — the unit the certificate itself prints (Matt, 2 Nov). */
  kgDiverted: number;
  areaM2: number | null;
  siteName: string | null;
  jobNumber: number | null;
}

/**
 * "Your Certificate of Recycling is ready" (M9.5).
 *
 * ── Why this one DOES attach the PDF, where the invoice does not ──────────
 * The invoice deliberately links instead of attaching, because an invoice
 * starts going out of date the moment a credit note is raised against it and
 * the portal always shows the current position.
 *
 * A certificate is the opposite kind of document. Its figures are frozen at
 * issue and can never move, so a copy in an inbox can never be stale — and the
 * recipient's whole purpose is to FORWARD it, into a Green Star submission or
 * to their own sustainability consultant. Making them log in to fetch a file
 * they need to send to somebody else is friction for no safety.
 *
 * The link is there as well, because the attachment is what gets lost.
 */
export function buildCertificateEmail(
  to: string,
  context: CertificateNoticeContext,
  pdf: Buffer | null,
): OutboundEmail {
  const where = [
    context.siteName,
    context.jobNumber === null ? null : `pickup #${String(context.jobNumber)}`,
  ]
    .filter((part): part is string => part !== null && part.trim() !== '')
    .join(', ');
  const filename = `Waste Diversion and Recycling Certificate ${context.reference}.pdf`;

  return {
    to,
    // The subject names the document as the attachment does (2 Nov).
    ...renderTemplate('certificate', {
      values: {
        accountName: context.accountName,
        reference: context.reference,
        weight: `${context.kgDiverted.toLocaleString('en-AU')} kg`,
        // An account-wide certificate has no one site to name.
        where: where === '' ? 'your sites' : where,
        areaM2: context.areaM2,
        // Empty when the PDF could not be made, so the sentence about it is left out.
        attachment: pdf ? filename : null,
      },
      buttonUrl: `${portal()}/portal/certificates`,
    }),
    /*
     * ⚠️ Omitted entirely rather than sent empty when the render failed. An
     * empty attachments array makes some clients show a paperclip with nothing
     * behind it, and the covering text already adapts.
     */
    ...(pdf
      ? {
          attachments: [
            {
              filename,
              contentType: 'application/pdf',
              content: pdf,
            },
          ],
        }
      : {}),
  };
}

/* ── The monthly pickup report (Matt, 16 Nov) ───────────────────────────── */

export interface MonthlyPickupReportContext {
  accountName: string;
  /** The month it covers, `2026-10`. */
  month: string;
  pickups: number;
  /** Null when nothing was weighed — the sentence about weight is then left out. */
  weightKg: number | null;
  /**
   * The customer is shown m² only, so `weightKg` is their per-kg pickups' alone
   * (7 Dec). Said so, or "950 kg" reads as the whole month's weight.
   */
  weightPerKgOnly?: boolean;
  areaM2: number;
  /** The freight items it was narrowed to; empty means every item. */
  items: readonly string[];
}

/**
 * "Monthly pickup report — October 2026", with last month's Pickup Volumes
 * spreadsheet attached — the same file as "Download Excel" on Reports.
 *
 * Attached for the certificate's reason: the recipient's job is to forward it
 * on. The link to the portal is there for the charts, which the emailed file
 * carries as tables.
 */
export function buildMonthlyPickupReportEmail(
  to: string,
  context: MonthlyPickupReportContext,
  file: { filename: string; content: Buffer },
): OutboundEmail {
  return {
    to,
    ...renderTemplate('monthly-pickup-report', {
      values: {
        accountName: context.accountName,
        month: monthName(context.month),
        pickups: `${context.pickups.toLocaleString('en-AU')} ${context.pickups === 1 ? 'pickup' : 'pickups'}`,
        weight:
          context.weightKg === null
            ? null
            : `${context.weightKg.toLocaleString('en-AU')} kg${context.weightPerKgOnly === true ? ' (pickups charged per kg)' : ''}`,
        // A kg-only customer collected no m² — the sentence is left out, never "0 m²".
        areaM2:
          context.areaM2 > 0
            ? context.areaM2.toLocaleString('en-AU', { maximumFractionDigits: 2 })
            : null,
        items: context.items.length > 0 ? context.items.join(', ') : null,
        attachment: file.filename,
      },
      buttonUrl: `${portal()}/portal/reports`,
    }),
    attachments: [
      {
        filename: file.filename,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        content: file.content,
      },
    ],
  };
}

/** `2026-10` → "October 2026". */
export function monthName(month: string): string {
  const [year = '0', number = '1'] = month.split('-');
  return new Date(Date.UTC(Number(year), Number(number) - 1, 1)).toLocaleString('en-AU', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/* ── Job updates (M8.1 · M8.2) ───────────────────────────────────────────── */

export interface JobNoticeContext {
  jobNumber: number;
  siteName: string;
  /**
   * Formatted for a person — "Tue 12 Sept", not an ISO date.
   *
   * On a booking this is the date we will collect BY (the SLA deadline); on a
   * readiness reminder it is the day the truck is booked to come.
   */
  when: string;
  /**
   * The customer's ready date, formatted. When present a booking reads "ready
   * from 24 Sept, collected by 1 Oct" — the deadline on its own read as the
   * day the truck was coming, which it is not.
   */
  readyFrom?: string | undefined;
  accountName: string;
}

/** "Ready from Thu 24 Sept, collected by Thu 1 Oct" — or the old one-date form. */
function collectionWindow(context: JobNoticeContext): string {
  if (!context.readyFrom) return `booked for ${context.when}`;
  if (context.readyFrom === context.when) return `booked for ${context.when}`;
  return `ready from ${context.readyFrom}, collected by ${context.when}`;
}

/**
 * "Your pickup is booked" (M8.1 · F12).
 *
 * ── Why the site is named before anything else ────────────────────────────
 * A supervisor runs several sites and receives messages about all of them. The
 * job number identifies it for us; the site identifies it for them, so it comes
 * first in both the SMS and the subject line.
 */
export function buildJobBookedEmail(to: string, context: JobNoticeContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('job-booked', {
      values: {
        ...jobValues(context),
        collectionWindow: collectionWindow(context),
        dateSummary: context.readyFrom ? `ready from ${context.readyFrom}` : context.when,
      },
      buttonUrl: `${portal()}/portal/jobs`,
    }),
  };
}

/** The site, the job number and the customer — on every pickup email. */
function jobValues(context: { siteName: string; jobNumber: number; accountName: string }) {
  return {
    siteName: context.siteName,
    jobNumber: context.jobNumber,
    accountName: context.accountName,
  };
}

export function buildJobBookedSms(to: string, context: JobNoticeContext): OutboundSms {
  const edited = editedSms('job-booked', {
    ...jobValues(context),
    collectionWindow: windowSentence(context),
  });
  if (edited !== null) return { to, body: edited, switchedOff: isSmsSwitchedOff('job-booked') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const window = smsSafe(windowSentence(context));
  const job = `Job #${String(context.jobNumber)}`;

  return {
    to,
    switchedOff: isSmsSwitchedOff('job-booked'),
    body: firstThatFits([
      `${brand}: pickup booked at ${site}. ${window}. ${job}. Please keep the pile clear and the gate open.`,
      `${brand}: pickup booked at ${site}. ${window}. ${job}.`,
      `${brand}: pickup booked. ${window}. ${job}.`,
    ]),
  };
}

/** The collection window as a sentence of its own, for an SMS. */
function windowSentence(context: JobNoticeContext): string {
  return context.readyFrom && context.readyFrom !== context.when
    ? `Ready from ${context.readyFrom}, collected by ${context.when}`
    : `Collection ${context.when}`;
}

/** "The driver is on the way" — the message that stops the "where are they?" call. */
export function buildJobEnRouteEmail(to: string, context: JobNoticeContext): OutboundEmail {
  return { to, ...renderTemplate('job-en-route', { values: jobValues(context) }) };
}

export function buildJobEnRouteSms(to: string, context: JobNoticeContext): OutboundSms {
  const edited = editedSms('job-en-route', jobValues(context));
  if (edited !== null) return { to, body: edited, switchedOff: isSmsSwitchedOff('job-en-route') };

  const brand = env.OTP_SENDER_NAME;

  return {
    to,
    switchedOff: isSmsSwitchedOff('job-en-route'),
    body:
      `${brand}: our driver is on the way to ${context.siteName} ` +
      `(job #${String(context.jobNumber)}). Access changed? Call 1300 395 438.`,
  };
}

export interface JobCompletedContext extends JobNoticeContext {
  areaM2: number | null;
  weightKg: number | null;
  bagCount: number;
  photoCount: number;
}

/**
 * "It is done, and here is what we took" (M8.2 · F24).
 *
 * ── Why the photos are linked and not attached ────────────────────────────
 * Two reasons. The mail interface carries no attachments today — adding them
 * reaches into the Graph client and the storage layer. More importantly, a
 * photo URL that works in an email has to work for whoever holds the email,
 * which means site photos would be readable by anyone the message was forwarded
 * to. In the portal they sit behind the same account scope as everything else,
 * and the message says how many there are so nobody has to guess whether the
 * driver took any.
 *
 * ⚠️ A `null` area is not zero — see the note in `schemas/jobs.ts`. A line
 * reading "0 m² recovered" on a hand-load stop is wrong in a way the customer
 * will repeat back to you.
 */
export function buildJobCompletedEmail(to: string, context: JobCompletedContext): OutboundEmail {
  const recovered = [
    context.areaM2 === null ? null : `${String(context.areaM2)} m²`,
    context.weightKg === null ? null : `${String(Math.round(context.weightKg / 100) / 10)} tonnes`,
    context.bagCount > 0 ? `${String(context.bagCount)} bags` : null,
  ].filter((part): part is string => part !== null);

  return {
    to,
    ...renderTemplate('job-completed', {
      values: {
        ...jobValues(context),
        // Empty — and so its sentence left out — when nothing was measured or photographed.
        recovered: recovered.join(' · '),
        photoCount: context.photoCount > 0 ? context.photoCount : null,
      },
      buttonUrl: `${portal()}/portal/jobs`,
    }),
  };
}

export function buildJobCompletedSms(to: string, context: JobCompletedContext): OutboundSms {
  const edited = editedSms('job-completed', {
    ...jobValues(context),
    // Empty — and so its line left out — when nothing was measured or photographed.
    areaM2: context.areaM2,
    photoCount: context.photoCount > 0 ? context.photoCount : null,
  });
  if (edited !== null) return { to, body: edited, switchedOff: isSmsSwitchedOff('job-completed') };

  const brand = env.OTP_SENDER_NAME;
  const area = context.areaM2 === null ? '' : ` ${String(context.areaM2)} m² collected.`;

  return {
    to,
    switchedOff: isSmsSwitchedOff('job-completed'),
    body: `${brand}: pickup at ${context.siteName} is complete.${area} Photos and details are in your portal.`,
  };
}

/* ── The readiness reminder (M8.3) ───────────────────────────────────────── */

export interface ReadinessContext extends JobNoticeContext {
  /** Deep link to this job's own screen — the tap-through (M8.3). */
  jobId: string;
}

/**
 * "Is the site ready for tomorrow?" — the direct attack on futile pickups.
 *
 * ── Why a link and not a reply ────────────────────────────────────────────
 * Matt framed this as replying to an SMS (F65). Inbound SMS parsing is
 * ambiguous — "no", "not tomorrow", "Wed instead" all have to be understood —
 * and a misread answer either sends a truck to a site that is not ready or
 * cancels one that is. A tap-through opens the job's own screen: nothing to
 * parse, fully audited, and identical for email and SMS.
 */
export function buildReadinessEmail(to: string, context: ReadinessContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('pickup-reminder', {
      values: { siteName: context.siteName, jobNumber: context.jobNumber, when: context.when },
      buttonUrl: `${portal()}/portal/jobs/${context.jobId}`,
    }),
  };
}

export function buildReadinessSms(to: string, context: ReadinessContext): OutboundSms {
  const url = `${portal()}/portal/jobs/${context.jobId}`;
  const edited = editedSms('pickup-reminder', {
    siteName: context.siteName,
    jobNumber: context.jobNumber,
    when: context.when,
    link: url,
  });
  if (edited !== null)
    return { to, body: edited, switchedOff: isSmsSwitchedOff('pickup-reminder') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const job = `job #${String(context.jobNumber)}`;

  return {
    to,
    switchedOff: isSmsSwitchedOff('pickup-reminder'),
    // The link is the point of the message, so it is never the part dropped.
    body: firstThatFits([
      `${brand}: is ${site} ready for tomorrow's pickup? If not, move it here: ${url}`,
      `${brand}: is the site for ${job} ready for tomorrow's pickup? If not: ${url}`,
      `${brand}: ${job} pickup is tomorrow. Not ready? ${url}`,
    ]),
  };
}

/* ── Messages on a pickup (M2.11) ────────────────────────────────────────── */

export interface JobMessageContext {
  jobId: string;
  jobNumber: number;
  siteName: string;
  accountName: string;
  /** Who wrote it, as the thread shows them. */
  author: string;
  /** The message, as typed. */
  body: string;
}

/**
 * "The office wrote to you about a pickup" (M2.11).
 *
 * ── Why the whole message is in the email ─────────────────────────────────
 * The point of emailing is that the customer can read it without signing in —
 * a new gate time or a question about the pile is exactly what they need on
 * their phone. The words are the office's own, written to them.
 *
 * ── Why it asks for the reply in the portal ───────────────────────────────
 * An emailed reply lands in a mailbox, not on the job: the office would read
 * it without the pickup it is about, and the thread on the job would be
 * missing half the conversation. The button opens the thread itself.
 */
export function buildJobMessageToCustomerEmail(
  to: string,
  context: JobMessageContext,
): OutboundEmail {
  return {
    to,
    ...renderTemplate('job-message-to-customer', {
      values: messageValues(context),
      buttonUrl: `${portal()}/portal/jobs/${context.jobId}#messages`,
    }),
  };
}

function messageValues(context: JobMessageContext) {
  return { ...jobValues(context), author: context.author, message: context.body };
}

/**
 * "A customer wrote about a pickup" — the office's copy (M2.11).
 *
 * Links to the job's Customer thread in the console, where the reply belongs.
 */
export function buildJobMessageToOfficeEmail(
  to: string,
  context: JobMessageContext,
): OutboundEmail {
  return {
    to,
    ...renderTemplate('job-message-to-office', {
      values: messageValues(context),
      buttonUrl: `${publicUrlFor('admin')}/admin/jobs/${context.jobId}?tab=comments&thread=customer`,
    }),
  };
}

/* ── When a pickup does not go ahead (M2.4 · M2.6) ───────────────────────── */

export interface JobFutileContext extends JobNoticeContext {
  jobId: string;
  /** Why the driver could not collect, in words — "Site not ready". */
  reason: string;
}

/**
 * "We could not collect today."
 *
 * ── Why the customer is told the same day ─────────────────────────────────
 * A futile pickup carries a fee, and until now the first the customer heard of
 * it was the invoice — weeks later, with nobody on site remembering the day.
 * Telling them while it is still fresh is what turns a dispute into "yes, the
 * pile was not ready".
 *
 * ⚠️ No amount. Whether the fee stands is the office's decision on the futile
 * review, and a figure in a text is a figure the customer argues with before
 * anybody has rung them.
 */
export function buildJobFutileEmail(to: string, context: JobFutileContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('job-futile', {
      values: { ...jobValues(context), reason: context.reason },
      buttonUrl: `${portal()}/portal/jobs/${context.jobId}`,
    }),
  };
}

/* ── Charges the office approved (Matt, 16 Nov) ──────────────────────────── */

export interface ChargeNoticeContext {
  jobNumber: number;
  siteName: string;
  accountName: string;
  /**
   * The charge type's name as the office has it in Settings (27 Nov: the
   * office renames types) — "Contamination charge" until somebody renames it.
   */
  chargeName: string;
  quantity: number;
  unitRate: string;
  amount: string;
  /** What the driver wrote — the contaminant. */
  note: string | null;
  /** The job's public photo page. */
  photosUrl: string;
}

/** "A contamination charge has been added to pickup #61309 … $90.00 plus GST." */
export function buildContaminationChargeEmail(
  to: string,
  context: ChargeNoticeContext,
): OutboundEmail {
  return {
    to,
    ...renderTemplate('contamination-charge', {
      values: {
        ...jobValues(context),
        chargeName: context.chargeName,
        amount: context.amount,
        note: context.note,
      },
      buttonUrl: context.photosUrl,
    }),
  };
}

/** "We collected 3 bags more than the order allowed … $30.00 each: $90.00 plus GST." */
export function buildExtraBagsChargeEmail(to: string, context: ChargeNoticeContext): OutboundEmail {
  return {
    to,
    ...renderTemplate('extra-bags-charge', {
      values: {
        ...jobValues(context),
        chargeName: context.chargeName,
        bags: `${String(context.quantity)} ${context.quantity === 1 ? 'bag' : 'bags'}`,
        unitRate: context.unitRate,
        amount: context.amount,
      },
      buttonUrl: context.photosUrl,
    }),
  };
}

export function buildJobFutileSms(to: string, context: JobFutileContext): OutboundSms {
  const edited = editedSms('job-futile', { ...jobValues(context), reason: context.reason });
  if (edited !== null) return { to, body: edited, switchedOff: isSmsSwitchedOff('job-futile') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const reason = smsSafe(context.reason);
  const job = `job #${String(context.jobNumber)}`;

  return {
    to,
    switchedOff: isSmsSwitchedOff('job-futile'),
    body: firstThatFits([
      `${brand}: we could not collect at ${site} today (${reason}). The office will call you to rebook. Ph 1300 395 438`,
      `${brand}: we could not collect ${job} today (${reason}). The office will call you to rebook. Ph 1300 395 438`,
      `${brand}: we could not collect ${job} today. The office will call you to rebook.`,
    ]),
  };
}

/** "Your pickup has been cancelled." */
export function buildJobCancelledEmail(to: string, context: JobNoticeContext): OutboundEmail {
  return { to, ...renderTemplate('job-cancelled', { values: jobValues(context) }) };
}

export function buildJobCancelledSms(to: string, context: JobNoticeContext): OutboundSms {
  const edited = editedSms('job-cancelled', jobValues(context));
  if (edited !== null) return { to, body: edited, switchedOff: isSmsSwitchedOff('job-cancelled') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const job = `job #${String(context.jobNumber)}`;

  return {
    to,
    switchedOff: isSmsSwitchedOff('job-cancelled'),
    body: firstThatFits([
      `${brand}: the pickup at ${site} (${job}) has been cancelled. If this is wrong, call 1300 395 438.`,
      `${brand}: pickup ${job} has been cancelled. If this is wrong, call 1300 395 438.`,
    ]),
  };
}

/** "Your pickup has a new date." */
export function buildJobMovedEmail(
  to: string,
  context: JobNoticeContext & { jobId: string },
): OutboundEmail {
  return {
    to,
    ...renderTemplate('job-moved', {
      values: { ...jobValues(context), collectionWindow: collectionWindow(context) },
      buttonUrl: `${portal()}/portal/jobs/${context.jobId}`,
    }),
  };
}

export function buildJobMovedSms(to: string, context: JobNoticeContext): OutboundSms {
  const edited = editedSms('job-moved', {
    ...jobValues(context),
    collectionWindow: windowSentence(context),
  });
  if (edited !== null) return { to, body: edited, switchedOff: isSmsSwitchedOff('job-moved') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const window = smsSafe(windowSentence(context));
  const job = `Job #${String(context.jobNumber)}`;

  return {
    to,
    switchedOff: isSmsSwitchedOff('job-moved'),
    body: firstThatFits([
      `${brand}: new date for the pickup at ${site}. ${window}. ${job}.`,
      `${brand}: new pickup date. ${window}. ${job}.`,
    ]),
  };
}

/* ── To a driver, about a job on their run ───────────────────────────────── */

export interface DriverJobContext {
  jobNumber: number;
  siteName: string;
  /** The run's day, formatted — "Fri 25 Sept". */
  runDay: string;
  /** Only on a move: the new ready date, formatted. */
  newReadyFrom?: string | undefined;
}

/**
 * "Do not collect it." — the office cancelled a job that is on your run.
 *
 * ⚠️ SMS first, whatever else is on file. A driver reads a text in the cab; an
 * email is found at the end of the day, after the wasted trip. The service only
 * falls back to email for a driver with no mobile at all.
 */
export function buildDriverJobCancelledSms(to: string, context: DriverJobContext): OutboundSms {
  const edited = editedSms('driver-job-cancelled', driverValues(context));
  if (edited !== null)
    return { to, body: edited, switchedOff: isSmsSwitchedOff('driver-job-cancelled') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const job = `job #${String(context.jobNumber)}`;
  const day = smsSafe(context.runDay);

  return {
    to,
    switchedOff: isSmsSwitchedOff('driver-job-cancelled'),
    body: firstThatFits([
      `${brand}: ${job} at ${site} on your ${day} run is CANCELLED. Do not collect it.`,
      `${brand}: ${job} on your ${day} run is CANCELLED. Do not collect it.`,
    ]),
  };
}

export function buildDriverJobCancelledEmail(to: string, context: DriverJobContext): OutboundEmail {
  return { to, ...renderTemplate('driver-job-cancelled', { values: driverValues(context) }) };
}

function driverValues(context: DriverJobContext) {
  return {
    jobNumber: context.jobNumber,
    siteName: context.siteName,
    runDay: context.runDay,
    newDate: context.newReadyFrom,
  };
}

/** The job's date moved past the run's day, so it came off the driver's run. */
export function buildDriverJobMovedSms(to: string, context: DriverJobContext): OutboundSms {
  const edited = editedSms('driver-job-moved', driverValues(context));
  if (edited !== null)
    return { to, body: edited, switchedOff: isSmsSwitchedOff('driver-job-moved') };

  const brand = smsSafe(env.OTP_SENDER_NAME);
  const site = smsSafe(context.siteName);
  const job = `job #${String(context.jobNumber)}`;
  const day = smsSafe(context.runDay);
  const moved = context.newReadyFrom ? ` has moved to ${smsSafe(context.newReadyFrom)} and` : '';

  return {
    to,
    switchedOff: isSmsSwitchedOff('driver-job-moved'),
    body: firstThatFits([
      `${brand}: ${job} at ${site}${moved} is off your ${day} run. Do not collect it.`,
      `${brand}: ${job}${moved} is off your ${day} run. Do not collect it.`,
      `${brand}: ${job} is off your ${day} run. Do not collect it.`,
    ]),
  };
}

export function buildDriverJobMovedEmail(to: string, context: DriverJobContext): OutboundEmail {
  return { to, ...renderTemplate('driver-job-moved', { values: driverValues(context) }) };
}

/* ── Asking for a purchase order (M7.3) ──────────────────────────────────── */

export interface PoRequestContext {
  accountName: string;
  /** As printed on the invoice, prefix included — "PGA-104234" or "104234". */
  invoiceNumber: string;
  totalIncGst: string;
  /** What the PO is FOR — "Contamination — timber offcuts". */
  chargeSummary: string;
  jobNumber: number | null;
  siteName: string | null;
}

/**
 * "We need a purchase order for this invoice."
 *
 * Sent from the awaiting-PO queue's "Send reminder". It names what the PO is
 * for, because "we need a PO for invoice 104234" is not something an accounts
 * clerk can raise without asking what it covers.
 */
export function buildPoRequestEmail(to: string, context: PoRequestContext): OutboundEmail {
  const where = [
    context.jobNumber === null ? null : `job #${String(context.jobNumber)}`,
    context.siteName,
  ]
    .filter((part): part is string => part !== null && part.trim() !== '' && part !== '—')
    .join(', ');

  return {
    to,
    ...renderTemplate('po-request', {
      values: {
        accountName: context.accountName,
        invoiceNumber: context.invoiceNumber,
        totalIncGst: context.totalIncGst,
        chargeSummary: context.chargeSummary,
        where,
      },
    }),
    // The PO number comes back as a reply, so this goes from accounts@.
    mailbox: 'accounts',
  };
}

/* ── Support (Sortd) ─────────────────────────────────────────────────────── */

export interface SupportTicketContext {
  /** Sortd's display id, e.g. `PLA-0042`, or "A new ticket" when it sent none. */
  reference: string;
  /** Which surface it came from, in words — "the driver app". */
  from: string;
  summary: string | null;
  /** Why the agent escalated, in words. */
  reason: string | null;
  /** The screen the person was on, when Sortd knows it. */
  reportedFrom: string | null;
  /** The Sortd portal, where the ticket is answered. Null when unset. */
  sortdUrl: string | null;
}

/**
 * "Somebody is waiting on a person" — the Sortd agent could not answer.
 *
 * Every field but `from` arrives from the webhook, so every one is escaped:
 * the summary is written from what the person typed, and a signed payload is
 * not the same as a safe one.
 */
export function buildSupportTicketEmail(to: string, context: SupportTicketContext): OutboundEmail {
  const named = context.reference !== 'A new ticket';

  return {
    to,
    ...renderTemplate('support-ticket', {
      values: {
        ticket: named ? `Support ticket ${context.reference}` : 'A new support ticket',
        from: context.from,
        summary: context.summary,
        reason: context.reason,
        reportedFrom: context.reportedFrom,
      },
      // No Sortd address configured: no button, and its line is left out.
      buttonUrl: context.sortdUrl,
    }),
  };
}
