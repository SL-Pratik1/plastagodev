import { BrandWriteSchema, LogoUploadRequestSchema } from '@plastago/shared';
import { Router } from 'express';
import { asyncHandler } from '../../lib/async-handler.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { brandController } from './brand.controller.js';
import {
  BrandIdParamsSchema,
  BrandImageParamsSchema,
  ImageConfirmSchema,
} from './brand.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Reading is open to signed-in staff (the pickers need it; the service refuses
 * customers). Every write is super-admin only, gated here AND in the service.
 */
export const brandRouter = Router();

brandRouter.use(requireAuth);

brandRouter.get('/', asyncHandler(brandController.list));

const SUPER_ADMIN = requireRole('super-admin');

brandRouter.post(
  '/',
  SUPER_ADMIN,
  validate({ body: BrandWriteSchema }),
  asyncHandler(brandController.create),
);

brandRouter.put(
  '/:id',
  SUPER_ADMIN,
  validate({ params: BrandIdParamsSchema, body: BrandWriteSchema }),
  asyncHandler(brandController.update),
);

/** ⚠️ ARCHIVES the brand. It is never removed — jobs and invoices point at it forever. */
brandRouter.post(
  '/:id/archive',
  SUPER_ADMIN,
  validate({ params: BrandIdParamsSchema }),
  asyncHandler(brandController.archive),
);

brandRouter.post(
  '/:id/restore',
  SUPER_ADMIN,
  validate({ params: BrandIdParamsSchema }),
  asyncHandler(brandController.restore),
);

/*
 * The logo and the GBCA badge, each in two steps: POST asks for somewhere to
 * PUT the bytes, PUT confirms once they have landed. The documents only change
 * on the confirm, so an abandoned upload leaves the previous image in place.
 */
brandRouter.post(
  '/:id/images/:slot',
  SUPER_ADMIN,
  validate({ params: BrandImageParamsSchema, body: LogoUploadRequestSchema }),
  asyncHandler(brandController.presignImage),
);

brandRouter.put(
  '/:id/images/:slot',
  SUPER_ADMIN,
  validate({ params: BrandImageParamsSchema, body: ImageConfirmSchema }),
  asyncHandler(brandController.confirmImage),
);

brandRouter.delete(
  '/:id/images/:slot',
  SUPER_ADMIN,
  validate({ params: BrandImageParamsSchema }),
  asyncHandler(brandController.removeImage),
);
