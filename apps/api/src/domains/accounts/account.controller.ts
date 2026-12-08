import type {
  AccountCommercialTermsSchema,
  AccountInvoiceTemplateBodySchema,
  AccountDraftSchema,
  AccountUpdateSchema,
  ContactDraftSchema,
} from '@plastago/shared';
import type { Request, Response } from 'express';
import type { ValidatedRequest } from '../../middleware/validate.js';
import { AppError } from '../../lib/app-error.js';
import { accountService, type Caller } from './account.service.js';
import type {
  AccountContactParamsSchema,
  AccountIdParamsSchema,
  AccountTypeBodySchema,
  InductionBodySchema,
  ListAccountsQuerySchema,
  RiskAssessmentBodySchema,
} from './account.schemas.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 *
 * Handlers are arrow-function properties, not methods: Express receives them as
 * bare references, so a `this`-bound method would silently lose its receiver.
 */
export const accountController = {
  list: async (
    req: ValidatedRequest<{ query: typeof ListAccountsQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    const result = await accountService.list(req.validated.query, callerOf(req));
    res.json(result);
  },

  get: async (
    req: ValidatedRequest<{ params: typeof AccountIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    const account = await accountService.get(req.validated.params.id, callerOf(req));
    res.json(account);
  },

  create: async (
    req: ValidatedRequest<{ body: typeof AccountDraftSchema }>,
    res: Response,
  ): Promise<void> => {
    const created = await accountService.create(req.validated.body, callerOf(req));
    /*
     * 201 with the created row AND what reached them.
     *
     * The row because the grid and the redirect both need its id; the welcome
     * outcome because the screen used to announce an invitation that was never
     * sent. A send that failed or was skipped is not a failed create — the
     * account stands either way — so it is reported, not thrown.
     */
    res.status(201).json(created);
  },

  /** M7.5 — assign an invoice template, or null to follow the brand. */
  commercialTermsImpact: async (
    req: ValidatedRequest<{ params: typeof AccountIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await accountService.commercialTermsImpact(req.validated.params.id, callerOf(req)));
  },

  setCommercialTerms: async (
    req: ValidatedRequest<{
      params: typeof AccountIdParamsSchema;
      body: typeof AccountCommercialTermsSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const result = await accountService.setCommercialTerms(
      req.validated.params.id,
      req.validated.body,
      callerOf(req),
    );
    res.json(result);
  },

  setInvoiceTemplate: async (
    req: ValidatedRequest<{
      params: typeof AccountIdParamsSchema;
      body: typeof AccountInvoiceTemplateBodySchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const account = await accountService.setInvoiceTemplate(
      req.validated.params.id,
      req.validated.body.invoiceTemplateId,
      callerOf(req),
    );
    res.json(account);
  },

  setRiskAssessmentRequired: async (
    req: ValidatedRequest<{
      params: typeof AccountIdParamsSchema;
      body: typeof RiskAssessmentBodySchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const account = await accountService.setRiskAssessmentRequired(
      req.validated.params.id,
      req.validated.body.required,
      callerOf(req),
    );
    res.json(account);
  },

  /** Matt, 7 Dec — the customer's induction rule. Returns the updated account. */
  setInductionRequired: async (
    req: ValidatedRequest<{
      params: typeof AccountIdParamsSchema;
      body: typeof InductionBodySchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const account = await accountService.setInductionRequired(
      req.validated.params.id,
      req.validated.body.required,
      callerOf(req),
    );
    res.json(account);
  },

  setAccountType: async (
    req: ValidatedRequest<{
      params: typeof AccountIdParamsSchema;
      body: typeof AccountTypeBodySchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const account = await accountService.setAccountType(
      req.validated.params.id,
      req.validated.body.accountType,
      callerOf(req),
    );
    res.json(account);
  },

  update: async (
    req: ValidatedRequest<{
      params: typeof AccountIdParamsSchema;
      body: typeof AccountUpdateSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const account = await accountService.update(
      req.validated.params.id,
      req.validated.body,
      callerOf(req),
    );
    res.json(account);
  },

  /* Contacts (8 Dec). Each answers with the customer's whole list. */

  addContact: async (
    req: ValidatedRequest<{ params: typeof AccountIdParamsSchema; body: typeof ContactDraftSchema }>,
    res: Response,
  ): Promise<void> => {
    const contacts = await accountService.addContact(
      req.validated.params.id,
      req.validated.body,
      callerOf(req),
    );
    res.status(201).json(contacts);
  },

  updateContact: async (
    req: ValidatedRequest<{
      params: typeof AccountContactParamsSchema;
      body: typeof ContactDraftSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const contacts = await accountService.updateContact(
      req.validated.params.id,
      req.validated.params.contactId,
      req.validated.body,
      callerOf(req),
    );
    res.json(contacts);
  },

  removeContact: async (
    req: ValidatedRequest<{ params: typeof AccountContactParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    const contacts = await accountService.removeContact(
      req.validated.params.id,
      req.validated.params.contactId,
      callerOf(req),
    );
    res.json(contacts);
  },
};

/**
 * The caller, from the session the auth middleware already resolved.
 *
 * Throws rather than defaulting if `req.auth` is missing — that means the route
 * was mounted without `requireAuth`, which is a routing bug and must fail
 * loudly rather than quietly running unscoped.
 */
function callerOf(req: Request): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
  return {
    roles: req.auth.roles as Caller['roles'],
    accountId: req.auth.accountId,
    name: req.auth.name,
  };
}
