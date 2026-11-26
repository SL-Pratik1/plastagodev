import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../lib/async-handler.js';
import { AppError } from '../../lib/app-error.js';
import {
  PlacePageQuerySchema,
  PlaceWriteSchema,
  ROLES,
  ZonePinApplySchema,
  ZonePinPreviewRequestSchema,
} from '@plastago/shared';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { placeController } from './place.controller.js';
import {
  AddressIdParamsSchema,
  AddressSessionQuerySchema,
  AddressSuggestQuerySchema,
  PlaceIdParamsSchema,
  SearchPlacesQuerySchema,
} from './place.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Every signed-in role reaches this, including a customer's site supervisor:
 * they book pickups in the portal and need the same suburb picker the office
 * uses. There is nothing account-specific in a list of suburbs, so there is
 * nothing here to scope.
 */
export const placeRouter = Router();

placeRouter.use(requireAuth);

placeRouter.get(
  '/places',
  validate({ query: SearchPlacesQuerySchema }),
  asyncHandler(placeController.search),
);

/* ── Street address suggestions (Matt, 2 Nov) ─────────────────────────────── */

/**
 * Everyone who fills in a booking form — the office and the customer's people.
 * Not a driver: nothing on the driver app types an address, and every call
 * here can reach a billed Google API.
 */
const ADDRESS_LOOKUP = requireRole(...ROLES.filter((role) => role !== 'driver'));

/**
 * Generous for one person typing — the browser waits for a pause before it
 * asks — and tight enough that a client stuck in a loop cannot run up the
 * Google bill. Keyed by user, because the office sits behind one address.
 */
const addressLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => req.auth?.userId ?? 'anonymous',
  handler: (_req, _res, next) => {
    next(new AppError(429, 'RATE_LIMITED', 'Too many address lookups — try again in a minute'));
  },
});

placeRouter.get(
  '/addresses',
  ADDRESS_LOOKUP,
  addressLimiter,
  validate({ query: AddressSuggestQuerySchema }),
  asyncHandler(placeController.suggestAddresses),
);

placeRouter.get(
  '/addresses/:id',
  ADDRESS_LOOKUP,
  addressLimiter,
  validate({ params: AddressIdParamsSchema, query: AddressSessionQuerySchema }),
  asyncHandler(placeController.lookUpAddress),
);

/* ── Administration (M6.3) ────────────────────────────────────────────────── */

/**
 * ⚠️ Reading is open to every signed-in role above, including a customer's site
 * supervisor. Writing is not.
 *
 * Looser than zone administration on purpose: adding a suburb is an operational
 * fact that writes no money row, where adding a ZONE writes a rate row on every
 * card for every schedule they have ever had. The service refuses independently
 * — the same double-gate the settings router documents, at its own setting.
 */
const PLACE_ADMIN = requireRole('super-admin', 'operations');

/** The whole table, archived rows included. `GET /places` above is the picker. */
placeRouter.get('/places/all', PLACE_ADMIN, asyncHandler(placeController.list));

/** One zone's suburbs, a page at a time (20 Nov). */
placeRouter.get(
  '/places/page',
  PLACE_ADMIN,
  validate({ query: PlacePageQuerySchema }),
  asyncHandler(placeController.page),
);

/*
 * A zone from a pin and a radius (Matt, 6 Nov). Registered BEFORE
 * `/places/:id` so "from-pin" is never read as an id. Same roles as adding
 * one suburb: it is the same statement — "we collect from here" — many times.
 */
placeRouter.get(
  '/places/localities',
  PLACE_ADMIN,
  validate({ query: SearchPlacesQuerySchema }),
  asyncHandler(placeController.localities),
);
placeRouter.post(
  '/places/from-pin/preview',
  PLACE_ADMIN,
  validate({ body: ZonePinPreviewRequestSchema }),
  asyncHandler(placeController.previewFromPin),
);
placeRouter.post(
  '/places/from-pin',
  PLACE_ADMIN,
  validate({ body: ZonePinApplySchema }),
  asyncHandler(placeController.applyFromPin),
);

placeRouter.post(
  '/places',
  PLACE_ADMIN,
  validate({ body: PlaceWriteSchema }),
  asyncHandler(placeController.create),
);

placeRouter.patch(
  '/places/:id',
  PLACE_ADMIN,
  validate({ params: PlaceIdParamsSchema, body: PlaceWriteSchema }),
  asyncHandler(placeController.update),
);

placeRouter.post(
  '/places/:id/restore',
  PLACE_ADMIN,
  validate({ params: PlaceIdParamsSchema }),
  asyncHandler(placeController.restore),
);

placeRouter.delete(
  '/places/:id',
  PLACE_ADMIN,
  validate({ params: PlaceIdParamsSchema }),
  asyncHandler(placeController.remove),
);
