import type { BrandWriteSchema, LogoUploadRequestSchema } from '@plastago/shared';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import type {
  BrandIdParamsSchema,
  BrandImageParamsSchema,
  ImageConfirmSchema,
} from './brand.schemas.js';
import { brandService, type Caller } from './brand.service.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 *
 * Arrow-function properties, not methods: Express receives them as bare
 * references, so a `this`-bound method would silently lose its receiver.
 */
export const brandController = {
  list: async (req: Request, res: Response): Promise<void> => {
    res.json(await brandService.list(callerOf(req)));
  },

  create: async (
    req: ValidatedRequest<{ body: typeof BrandWriteSchema }>,
    res: Response,
  ): Promise<void> => {
    res.status(201).json(await brandService.create(req.validated.body, callerOf(req)));
  },

  update: async (
    req: ValidatedRequest<{ params: typeof BrandIdParamsSchema; body: typeof BrandWriteSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await brandService.update(req.validated.params.id, req.validated.body, callerOf(req)));
  },

  archive: async (
    req: ValidatedRequest<{ params: typeof BrandIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await brandService.archive(req.validated.params.id, callerOf(req)));
  },

  restore: async (
    req: ValidatedRequest<{ params: typeof BrandIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await brandService.restore(req.validated.params.id, callerOf(req)));
  },

  presignImage: async (
    req: ValidatedRequest<{
      params: typeof BrandImageParamsSchema;
      body: typeof LogoUploadRequestSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const { id, slot } = req.validated.params;
    res.json(await brandService.presignImage(id, slot, req.validated.body, callerOf(req)));
  },

  confirmImage: async (
    req: ValidatedRequest<{
      params: typeof BrandImageParamsSchema;
      body: typeof ImageConfirmSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    const { id, slot } = req.validated.params;
    res.json(await brandService.confirmImage(id, slot, req.validated.body.key, callerOf(req)));
  },

  removeImage: async (
    req: ValidatedRequest<{ params: typeof BrandImageParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    const { id, slot } = req.validated.params;
    res.json(await brandService.removeImage(id, slot, callerOf(req)));
  },
};

function callerOf(req: Request): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
  return { roles: req.auth.roles as Caller['roles'], userId: req.auth.userId };
}
