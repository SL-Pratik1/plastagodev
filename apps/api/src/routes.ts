import { API_PREFIX } from '@plastago/shared';
import { Router, type Express } from 'express';
import { accountRouter } from './domains/accounts/account.router.js';
import { authRouter } from './domains/auth/auth.router.js';
import { brandRouter } from './domains/brands/brand.router.js';
import { freightItemRouter } from './domains/freight-items/freight-item.router.js';
import { emailTemplateRouter } from './domains/email-templates/email-template.router.js';
import { smsTemplateRouter } from './domains/sms-templates/sms-template.router.js';
import {
  bookingConfirmationSettingsRouter,
  portalBookingConfirmationRouter,
} from './domains/booking-confirmations/booking-confirmation.router.js';
import { publicRouter } from './domains/photo-links/photo-link.router.js';
import { dashboardRouter } from './domains/dashboard/dashboard.router.js';
import { dispatchRouter } from './domains/dispatch/dispatch.router.js';
import { driverRouter } from './domains/driver/driver.router.js';
import { termsRouter } from './domains/terms/terms.router.js';
import { driverLocationRouter, liveDriverMapRouter } from './domains/tracking/tracking.router.js';
import { extractorRouter } from './domains/extractor/extractor.router.js';
import { xeroRouter } from './domains/xero/xero.router.js';
import { vehicleRouter } from './domains/fleet/vehicle.router.js';
import { healthRouter } from './domains/health/health.router.js';
import { invoiceRouter } from './domains/invoices/invoice.router.js';
import { jobRouter } from './domains/jobs/job.router.js';
import { notificationRouter } from './domains/notifications/notification.router.js';
import { lookupRouter } from './domains/lookups/lookup.router.js';
import { placeRouter } from './domains/places/place.router.js';
import { rosterRouter } from './domains/roster/roster.router.js';
import { reportRouter } from './domains/reports/report.router.js';
import { portalRouter } from './domains/portal/portal.router.js';
import { poWebhookRouter } from './domains/queues/po-webhook.router.js';
import { queueRouter } from './domains/queues/queue.router.js';
import { settingsRouter } from './domains/settings/settings.router.js';
import { sortdRouter } from './domains/sortd/sortd.router.js';
import { userRouter } from './domains/users/user.router.js';
import { storageRouter } from './domains/storage/storage.router.js';

/**
 * Single place where routers are mounted. Adding a domain means one import and
 * one `use` line here — nothing is auto-discovered, so the routing table is
 * always readable in one file.
 */
export function mountRoutes(app: Express): void {
  // Platform probes live outside the versioned contract.
  app.use(healthRouter);

  // The stub storage provider stands in for S3 in development. Unreachable when
  // STORAGE_PROVIDER=s3 — see the note on the router.
  app.use(storageRouter);

  const v1 = Router();

  // Unauthenticated by design — this is how a session begins (§9).
  v1.use('/auth', authRouter);

  // M2.8 · W8 — accounts. Authenticated inside the router, not here, so a new
  // route cannot be added unprotected by omission.
  v1.use('/accounts', accountRouter);

  // M2.4 · M6 · W7 — platform settings, and the pricing preview that lives with
  // them because a quote is a settings lookup, not a job.
  // Client, 7 Dec — the wording of "Confirm before you book". Super Admin only;
  // mounted ahead of `/settings` so that router's gates never see it.
  v1.use('/settings/booking-confirmations', bookingConfirmationSettingsRouter);
  v1.use('/settings', settingsRouter);

  // Brands (2 Nov) — the letterhead, bank, prefix and terms each document is
  // issued under. Read by all staff, written by a super-admin.
  v1.use('/brands', brandRouter);
  // Freight items (Matt, 2 Nov) — what a pickup can collect.
  v1.use('/freight-items', freightItemRouter);
  // Email templates (Matt, 2 Nov) — the wording of every outgoing email.
  v1.use('/email-templates', emailTemplateRouter);
  // SMS templates (Matt, 5 Nov) — the wording of every outgoing text.
  v1.use('/sms-templates', smsTemplateRouter);

  // The public photo page behind the link on every invoice (2 Nov). NO sign-in:
  // the token in the link is the access check. Rate-limited in the router.
  v1.use('/public', publicRouter);

  // M2.1 — the suburb picker. Mounted under `/lookups` because that is what it
  // is to every caller; the remaining lookup lists join it here.
  v1.use('/lookups', placeRouter);

  // M3 — dispatch. Runs, the allocation board and the map. Internal only:
  // the router gates the whole domain, because a customer has no scoped view
  // of a run.
  // The live driver map (25 Nov) — mounted before `/dispatch` so its path is
  // never mistaken for one of the board's.
  v1.use('/dispatch/live-drivers', liveDriverMapRouter);
  v1.use('/dispatch', dispatchRouter);

  // M2 — jobs. The centre of the system: everything else either feeds it or
  // reads from it.
  v1.use('/jobs', jobRouter);

  // M4 — the driver's phone. Everything under here is scoped to the signed-in
  // driver's own work; see the note on the router.
  // The phone's position while a run is started (25 Nov). Its own router: a
  // ping is never queued, so it skips the replay protection `/driver` applies.
  v1.use('/driver/location', driverLocationRouter);
  v1.use('/driver', driverRouter);

  // M7 — invoicing. Reads are scoped so a customer sees their own; the acts
  // that decide what gets billed are gated in the service.
  v1.use('/invoices', invoiceRouter);

  // Matt, 21 Oct — the terms library and what each customer signed.
  v1.use('/terms', termsRouter);

  // M2.6 · M2.7 · M7.3 — the office's worklists. Everything waiting on a human
  // decision, oldest first, because the old row is the one that costs money.
  v1.use('/queues', queueRouter);

  /*
   * I6 — the purchase-order extractor's callback.
   *
   * Mounted apart from `/queues` because it is the one route in the versioned
   * API with no session: the caller is a machine and authenticates with a shared
   * secret instead. Keeping it out of `queueRouter` means that router's contract
   * stays "everything here is authenticated" — see the note on the router.
   */
  v1.use('/webhooks', poWebhookRouter);

  /*
   * I6 — the Extractor tab's session broker.
   *
   * Mounted apart from `/queues` and `/settings` because it belongs to neither:
   * it authorises nothing about a purchase order and configures nothing on this
   * side. Its whole job is to mint a third party's credential for a browser
   * without the credential that mints it ever reaching one.
   */
  v1.use('/extractor', extractorRouter);

  /*
   * I1 · M7.8 — the Xero connection.
   *
   * ⚠️ Mounted BEFORE nothing in particular, but note that its own router
   * exposes `GET /xero/callback` without the auth gate: that path is a
   * top-level redirect back from login.xero.com, not a call from the app. The
   * single-use `state` row is what authorises it. See the router.
   */
  v1.use('/xero', xeroRouter);

  /*
   * The support bubble's session broker (Sortd). Every authenticated user on
   * every surface; it mints a third party's credential for the browser without
   * the key that mints it ever reaching one. Its webhook is NOT here — it needs
   * the raw body, so it is mounted in `server.ts`.
   */
  v1.use('/sortd', sortdRouter);

  // M5 — the customer portal. Scoped entirely from the session; no route here
  // takes an account id, so no URL can widen what a customer sees.
  // Client, 7 Dec — that box as the signed-in customer reads it, their own fees
  // filled in. Ahead of `/portal`, whose customer-only gate would refuse the office.
  v1.use('/portal/booking-confirmations', portalBookingConfirmationRouter);
  v1.use('/portal', portalRouter);

  // M1.5 — who can get into the system. Gated to operations and super-admins;
  // customers manage their own supervisors through the portal instead.
  v1.use('/users', userRouter);

  // M9.7 · F43 — the fleet. Odometer and expenses go in, cost per kilometre
  // comes out; nothing here accepts a cost figure.
  v1.use('/vehicles', vehicleRouter);

  // M9.1-M9.6 — fixed named reports, plus M9.5 diversion certificates. No
  // generic query endpoint, deliberately: see the note on the router.
  v1.use('/reports', reportRouter);

  // M8.7 — the internal notification centre. Scoped to the caller's own inbox;
  // no route takes a user id.
  v1.use('/notifications', notificationRouter);

  // M9.4 · F15 — the admin dashboard. One call for the whole screen.
  v1.use('/dashboard', dashboardRouter);

  /*
   * M9.8 · F53 / M9.9 · F22 — the office's view of the driver: credentials,
   * training and how their quarter went. `/driver` (singular, above) is the
   * driver's OWN app and a different audience entirely.
   */
  v1.use('/drivers', rosterRouter);

  /*
   * Reference lists for pickers. Mounted alongside the place router, which owns
   * `/lookups/places` — a public suburb table and the customer register have
   * different access rules, so they stay different domains.
   */
  v1.use('/lookups', lookupRouter);

  v1.get('/', (_req, res) => {
    res.json({ message: 'PlastaGo API v1', docs: '/openapi.json' });
  });

  app.use(API_PREFIX, v1);
}
