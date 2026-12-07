import { DRIVER_LOCATION_RETENTION_DAYS } from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const DRIVER_LOCATIONS_COLLECTION = 'driverlocations';

/** Seconds in the retention window — what the TTL index is given. */
export const LOCATION_RETENTION_SECONDS = DRIVER_LOCATION_RETENTION_DAYS * 24 * 60 * 60;

/**
 * Where a position came from (7 Dec):
 * - `ping` — the phone's 30-second location ping (`POST /driver/location`);
 * - `action` — the position a job action carried (Start driving, Arrived, a
 *   photo, Complete…).
 *
 * The map treats both alike. Kept so "the dot only moves at actions" can be
 * answered from the data: a run whose points are all `action` is a phone that
 * is not pinging.
 */
export const LOCATION_SOURCES = ['ping', 'action'] as const;
export type LocationSource = (typeof LOCATION_SOURCES)[number];

/**
 * One position a driver's phone sent (25 Nov) — the live driver map.
 *
 * ── One collection for the latest position AND the route ─────────────────
 * The latest position is simply the newest row, and today's route is today's
 * rows in order. A separate "latest" document per driver would be a second copy
 * of the same fact that could disagree with the route it ends.
 *
 * ── Deleted after 7 days, by Mongo itself ─────────────────────────────────
 * The TTL index on `recordedAt` removes a row seven days after the phone took
 * the fix (the TTL monitor runs about once a minute). Nothing in the app has to
 * remember to clean up, and nothing older can be read, because it is gone.
 *
 * Only ever written while the driver has a started run — the service refuses
 * anything else — so off-duty positions are never stored in the first place.
 */
const driverLocationSchema = new Schema(
  {
    /** REFERENCE → `users._id`. */
    driverId: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    /** REFERENCE → `runs._id` — the started run the driver was on. */
    runId: { type: Schema.Types.ObjectId, required: true, ref: 'Run' },
    latitude: { type: Number, required: true, min: -90, max: 90 },
    longitude: { type: Number, required: true, min: -180, max: 180 },
    /** The phone's own estimate, in metres. Null when it gave none. */
    accuracyMetres: { type: Number, default: null, min: 0 },
    /** When the phone took the fix. Orders the route; drives the expiry. */
    recordedAt: { type: Date, required: true },
    /** When the server got it — "last seen" and the greying go by this. */
    receivedAt: { type: Date, required: true },
    /** A ping or a job action's position. Rows from before 7 Dec are pings. */
    source: { type: String, enum: LOCATION_SOURCES, default: 'ping' },
  },
  { collection: DRIVER_LOCATIONS_COLLECTION, versionKey: false },
);

/** Deletes a position 7 days after it was recorded. */
driverLocationSchema.index(
  { recordedAt: 1 },
  { expireAfterSeconds: LOCATION_RETENTION_SECONDS, name: 'expire_after_retention' },
);

/** One driver's positions, newest first — the latest fix and the day's route. */
driverLocationSchema.index({ driverId: 1, recordedAt: -1 }, { name: 'driver_recent' });

export const DriverLocationModel = model('DriverLocation', driverLocationSchema);
