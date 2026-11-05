import type { FreightItemWriteSchema } from '@plastago/shared';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import type { FreightItemIdParamsSchema } from './freight-item.schemas.js';
import { freightItemService, type Caller } from './freight-item.service.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 *
 * Arrow-function properties, not methods: Express receives them as bare
 * references, so a `this`-bound method would silently lose its receiver.
 */
export const freightItemController = {
  list: async (req: Request, res: Response): Promise<void> => {
    res.json(await freightItemService.list(callerOf(req)));
  },

  create: async (
    req: ValidatedRequest<{ body: typeof FreightItemWriteSchema }>,
    res: Response,
  ): Promise<void> => {
    res.status(201).json(await freightItemService.create(req.validated.body, callerOf(req)));
  },

  update: async (
    req: ValidatedRequest<{
      params: typeof FreightItemIdParamsSchema;
      body: typeof FreightItemWriteSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    res.json(
      await freightItemService.update(req.validated.params.id, req.validated.body, callerOf(req)),
    );
  },

  archive: async (
    req: ValidatedRequest<{ params: typeof FreightItemIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await freightItemService.archive(req.validated.params.id, callerOf(req)));
  },

  restore: async (
    req: ValidatedRequest<{ params: typeof FreightItemIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await freightItemService.restore(req.validated.params.id, callerOf(req)));
  },
};

function callerOf(req: Request): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
  return { roles: req.auth.roles as Caller['roles'] };
}
