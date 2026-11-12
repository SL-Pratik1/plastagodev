import * as z from 'zod';
import { ZoneSchema } from './party.js';
import { ObjectIdSchema } from './primitives.js';

/**
 * Zones made from a pin and a radius (Matt, 6 Nov): *"put a pin here and say,
 * within 25 kilometres of that area, I want to put all those suburbs into a
 * zone… because that's a lot of data entry."*
 *
 * The suburbs come from a bundled list of every NSW suburb with its centre
 * point (a LOCALITY). Adding one to a zone copies it into the serviced-suburb
 * register (`Place`); a suburb already there is MOVED only when asked.
 */

/** The widest circle one go may draw — wide enough for a regional zone, not the state. */
export const MAX_ZONE_RADIUS_KM = 100;

/** One NSW suburb from the bundled list. */
export const LocalitySchema = z
  .object({
    id: ObjectIdSchema,
    suburb: z.string(),
    postcode: z.string(),
    state: z.string(),
    latitude: z.number(),
    longitude: z.number(),
    /** "Kellyville NSW 2155" — what the picker shows. */
    label: z.string(),
  })
  .meta({ id: 'Locality' });

export type Locality = z.infer<typeof LocalitySchema>;

/** The circle: a centre in NSW and a radius in whole kilometres. */
export const ZonePinSchema = z
  .object({
    /** NSW lies between about −28° and −38°; anything else is a typo, not a suburb. */
    latitude: z
      .number({ error: 'Choose the centre' })
      .min(-38, 'The centre must be in NSW')
      .max(-28, 'The centre must be in NSW'),
    longitude: z
      .number({ error: 'Choose the centre' })
      .min(140.9, 'The centre must be in NSW')
      .max(153.7, 'The centre must be in NSW'),
    radiusKm: z
      .number({ error: 'Enter the distance in km' })
      .int('Use whole kilometres, e.g. 25')
      .min(1, 'At least 1 km')
      .max(MAX_ZONE_RADIUS_KM, `At most ${String(MAX_ZONE_RADIUS_KM)} km at a time`),
  })
  .meta({ id: 'ZonePin' });

export type ZonePin = z.infer<typeof ZonePinSchema>;

export const ZonePinPreviewRequestSchema = ZonePinSchema.extend({ zoneId: ZoneSchema }).meta({
  id: 'ZonePinPreviewRequest',
});

export type ZonePinPreviewRequest = z.infer<typeof ZonePinPreviewRequestSchema>;

export const PIN_SUBURB_STATUSES = ['new', 'in-this-zone', 'in-other-zone', 'retired'] as const;
export const PinSuburbStatusSchema = z.enum(PIN_SUBURB_STATUSES).meta({ id: 'PinSuburbStatus' });
export type PinSuburbStatus = z.infer<typeof PinSuburbStatusSchema>;

/** One suburb inside the circle, and what adding it would do. */
export const PinSuburbSchema = z
  .object({
    localityId: ObjectIdSchema,
    suburb: z.string(),
    postcode: z.string(),
    label: z.string(),
    /** From the pin to the suburb's centre, to 0.1 km. */
    distanceKm: z.number().nonnegative(),
    /**
     * • new — not serviced yet; adding it puts it in this zone.
     * • in-this-zone — already here; nothing to do.
     * • in-other-zone — serviced under another zone; MOVED only if ticked.
     * • retired — in the register but switched off; brought back into this zone if ticked.
     */
    status: PinSuburbStatusSchema,
    /** The register row, when there is one. */
    placeId: ObjectIdSchema.nullable(),
    /** Its zone today, when there is one. */
    zoneLabel: z.string().nullable(),
  })
  .meta({ id: 'PinSuburb' });

export type PinSuburb = z.infer<typeof PinSuburbSchema>;

export const ZonePinPreviewSchema = z
  .object({
    zoneId: ZoneSchema,
    suburbs: z.array(PinSuburbSchema),
  })
  .meta({ id: 'ZonePinPreview' });

export type ZonePinPreview = z.infer<typeof ZonePinPreviewSchema>;

/** The most suburbs one go may add or move — a 100 km circle around Sydney is under this. */
export const MAX_PIN_SUBURBS = 3000;

/**
 * What to do with the circle: the localities to ADD (new ones) and the
 * register rows to MOVE here (another zone's, or retired ones to bring back).
 * Both explicit — nothing in another zone moves unless it is listed.
 */
export const ZonePinApplySchema = ZonePinPreviewRequestSchema.extend({
  add: z.array(ObjectIdSchema).max(MAX_PIN_SUBURBS),
  move: z.array(ObjectIdSchema).max(MAX_PIN_SUBURBS),
}).meta({ id: 'ZonePinApply' });

export type ZonePinApply = z.infer<typeof ZonePinApplySchema>;

export const ZonePinResultSchema = z
  .object({
    /** Suburbs added to the register in this zone. */
    added: z.number().int().nonnegative(),
    /** Suburbs moved here from another zone, or brought back from retired. */
    moved: z.number().int().nonnegative(),
    /** Asked for, but already in this zone or added by someone else meanwhile. */
    skipped: z.number().int().nonnegative(),
  })
  .meta({ id: 'ZonePinResult' });

export type ZonePinResult = z.infer<typeof ZonePinResultSchema>;
