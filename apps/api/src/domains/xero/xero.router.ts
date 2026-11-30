import {
  XeroContactLinkBodySchema,
  XeroContactSearchQuerySchema,
  XeroInvoiceSettingSchema,
} from '@plastago/shared';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { AppError } from '../../lib/app-error.js';
import { asyncHandler } from '../../lib/async-handler.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { xeroController } from './xero.controller.js';
import { XeroAccountParamsSchema, XeroCallbackQuerySchema } from './xero.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * ── Why the callback is mounted BEFORE the auth gate ──────────────────────
 * `GET /callback` is a top-level navigation arriving from login.xero.com, not
 * a call from the PlastaGo app. Requiring a session there would fail for a
 * reason that has nothing to do with the user: the browser is following a
 * cross-site redirect, and any cookie set `SameSite=Strict` is withheld on
 * exactly that kind of navigation. The result would be a connection that
 * cannot be completed in some browsers and can in others — the worst class of
 * bug to diagnose.
 *
 * It is not unauthenticated in the sense that matters. The single-use `state`
 * row is the credential: it was created by a signed-in super administrator,
 * it expires in ten minutes, it is destroyed atomically on use, and without a
 * matching row the request does nothing. See `xero.service.ts`.
 *
 * ── Why everything else is super-admin only ───────────────────────────────
 * There is one decision in this domain — "may this person bind PlastaGo's
 * invoicing to a set of accounting books" — and it does not vary by route.
 * The service asserts it again rather than trusting the router, because this
 * gate is coarse by design and the service is what a test exercises.
 */
export const xeroRouter = Router();

xeroRouter.get(
  '/callback',
  validate({ query: XeroCallbackQuerySchema }),
  asyncHandler(xeroController.callback),
);

xeroRouter.use(requireAuth);

/* ── Customer ↔ Xero contact links (27 Nov) ─────────────────────────────── */

/**
 * The roles that hold invoice finance rights — the invoices router's own
 * three. Mounted BEFORE the super-admin gate below: binding PlastaGo to a set
 * of books is the Super Admin's decision, but which contact in those books a
 * customer is billed to is part of the office's everyday invoicing.
 */
const MAY_LINK = requireRole('super-admin', 'operations', 'office-staff');

/**
 * Every keystroke in the picker can become a Xero call, and Xero allows sixty
 * a minute for the WHOLE organisation — invoice pushes included. The browser
 * waits for a pause before it asks; this stops a stuck page from spending the
 * allowance the invoices need. Keyed by user: the office sits behind one IP.
 */
const contactSearchLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => req.auth?.userId ?? 'anonymous',
  handler: (_req, _res, next) => {
    next(new AppError(429, 'RATE_LIMITED', 'Too many Xero searches — wait a minute and try again'));
  },
});

xeroRouter.get(
  '/contacts',
  MAY_LINK,
  contactSearchLimiter,
  validate({ query: XeroContactSearchQuerySchema }),
  asyncHandler(xeroController.searchContacts),
);
xeroRouter.get('/contact-links/summary', MAY_LINK, asyncHandler(xeroController.linkSummary));
xeroRouter.get(
  '/accounts/:accountId/contact',
  MAY_LINK,
  validate({ params: XeroAccountParamsSchema }),
  asyncHandler(xeroController.contactLink),
);
xeroRouter.put(
  '/accounts/:accountId/contact',
  MAY_LINK,
  validate({ params: XeroAccountParamsSchema, body: XeroContactLinkBodySchema }),
  asyncHandler(xeroController.linkContact),
);
xeroRouter.delete(
  '/accounts/:accountId/contact',
  MAY_LINK,
  validate({ params: XeroAccountParamsSchema }),
  asyncHandler(xeroController.unlinkContact),
);

/* ── The connection itself — Super Admin only ───────────────────────────── */

xeroRouter.use(requireRole('super-admin'));

xeroRouter.get('/status', asyncHandler(xeroController.status));
/** "Send invoices as: Draft / Approved" (25 Nov). */
xeroRouter.put(
  '/invoice-status',
  validate({ body: XeroInvoiceSettingSchema }),
  asyncHandler(xeroController.setInvoiceStatus),
);
xeroRouter.post('/connect', asyncHandler(xeroController.connect));
xeroRouter.delete('/connection', asyncHandler(xeroController.disconnect));
