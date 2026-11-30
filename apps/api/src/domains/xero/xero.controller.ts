import type {
  XeroContactLinkBodySchema,
  XeroContactSearchQuerySchema,
  XeroInvoiceSettingSchema,
} from '@plastago/shared';
import type { Request, Response } from 'express';
import { publicUrlFor } from '../../config/env.js';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import { type XeroAccountParamsSchema, type XeroCallbackQuerySchema } from './xero.schemas.js';
import { xeroService, type Caller } from './xero.service.js';

/** Controller layer — HTTP in, HTTP out. No business rules, no Mongoose. */

function callerFrom(req: Request): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
  // `req.auth.roles` is widened to `string[]` on the Express type. Narrowed
  // here the same way `invoice.controller` does, at the one boundary where the
  // session's shape meets the domain's.
  return {
    userId: req.auth.userId,
    name: req.auth.name,
    roles: req.auth.roles as Caller['roles'],
  };
}

/** Where the browser is sent after the Xero round trip, success or not. */
const XERO_PAGE = '/admin/xero';

export const xeroController = {
  status: async (req: Request, res: Response): Promise<void> => {
    res.json(await xeroService.status(callerFrom(req)));
  },

  setInvoiceStatus: async (
    req: ValidatedRequest<{ body: typeof XeroInvoiceSettingSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await xeroService.setInvoiceStatus(req.validated.body, callerFrom(req)));
  },

  /**
   * Hands back the Xero URL rather than redirecting.
   *
   * ── Why not a 302 ─────────────────────────────────────────────────────
   * The caller is `fetch` from a signed-in page, and a redirect would be
   * followed by the fetch itself — landing Xero's HTML login page inside an
   * XHR response where nothing can render it. The page needs the URL so it can
   * navigate the WHOLE window, which is the only thing that works for a
   * third-party login.
   *
   * POST because it creates a single-use state row, and a GET that does that
   * is one a browser or a link prefetcher is entitled to repeat.
   */
  connect: async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await xeroService.beginConnect(callerFrom(req)));
  },

  /**
   * Xero's redirect back. Deliberately unauthenticated — see the router.
   *
   * Always answers with a redirect to the Xero page, never with JSON: the
   * caller is a browser mid-navigation, and an error envelope in the address
   * bar is a dead end with no way back into PlastaGo.
   */
  callback: async (
    req: ValidatedRequest<{ query: typeof XeroCallbackQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    const result = await xeroService.completeCallback(req.validated.query);

    const params = new URLSearchParams({
      xero: result.ok ? 'connected' : 'failed',
      message: result.message,
    });

    /*
     * The CONSOLE's origin, not `PUBLIC_APP_URL`. `/admin/xero` exists on one
     * surface only, and the person completing this round trip is an office
     * administrator returning from Xero's consent screen — sending them to the
     * customer portal's address would end a working OAuth flow on a 404, with
     * the connection actually established and nothing on screen saying so.
     */
    res.redirect(`${publicUrlFor('admin')}${XERO_PAGE}?${params.toString()}`);
  },

  disconnect: async (req: Request, res: Response): Promise<void> => {
    await xeroService.disconnect(callerFrom(req));
    res.status(204).send();
  },

  /* ── Customer ↔ Xero contact links (27 Nov) ────────────────────────── */

  searchContacts: async (
    req: ValidatedRequest<{ query: typeof XeroContactSearchQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await xeroService.searchContacts(req.validated.query, callerFrom(req)));
  },

  linkSummary: async (req: Request, res: Response): Promise<void> => {
    res.json(await xeroService.linkSummary(callerFrom(req)));
  },

  contactLink: async (
    req: ValidatedRequest<{ params: typeof XeroAccountParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await xeroService.contactLink(req.validated.params.accountId, callerFrom(req)));
  },

  linkContact: async (
    req: ValidatedRequest<{
      params: typeof XeroAccountParamsSchema;
      body: typeof XeroContactLinkBodySchema;
    }>,
    res: Response,
  ): Promise<void> => {
    res.json(
      await xeroService.linkContact(
        req.validated.params.accountId,
        req.validated.body,
        callerFrom(req),
      ),
    );
  },

  unlinkContact: async (
    req: ValidatedRequest<{ params: typeof XeroAccountParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await xeroService.unlinkContact(req.validated.params.accountId, callerFrom(req)));
  },
};
