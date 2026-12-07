import { Schema, model } from 'mongoose';

export const BOOKING_CONFIRMATION_SETTINGS_COLLECTION = 'bookingconfirmationsettings';

/** The one row's id. There is only ever one box on the booking form. */
export const BOOKING_CONFIRMATION_SETTINGS_ID = 'singleton';

/** A piece of wording: the Super Admin's text, or null for the shipped default. */
const wording = { type: String, default: null } as const;

/**
 * The wording of "Confirm before you book" on the customer's booking form
 * (client, 7 Dec: "needs to be edited/editable").
 *
 * ── A singleton, in its own collection ────────────────────────────────────
 * One box, so one row — `_id: 'singleton'`, the same shape as `xerosettings`.
 * Its own collection rather than a field on `settings`: that document is the
 * platform's pricing and invoicing configuration, written by other screens,
 * and a save there must never be able to put this wording back, or the other
 * way round.
 *
 * ── Null means "the default", per field ───────────────────────────────────
 * Each piece is stored only while it differs from the shipped wording
 * (`DEFAULT_BOOKING_CONFIRMATIONS` in `@plastago/shared`). A field left on
 * its default therefore follows the default if the code's wording is ever
 * corrected, and "Reset to default" is eight nulls rather than a copy of
 * today's text that would quietly stop being the default tomorrow.
 *
 * "Reset" nulls the fields and keeps the row, so the Settings screen can still
 * say who reset it and when.
 *
 * ⚠️ What a customer TICKED is not here. Their answers are stored on
 * `readinesscertifications` under the same three names they always were; this
 * row only decides the words beside the boxes.
 */
const bookingConfirmationSettingSchema = new Schema(
  {
    _id: { type: String, default: BOOKING_CONFIRMATION_SETTINGS_ID },
    title: wording,
    intro: wording,
    readyLabel: wording,
    readyHint: wording,
    accessLabel: wording,
    accessHint: wording,
    cleanLabel: wording,
    cleanHint: wording,
    /** REFERENCE → `users._id` — who last saved or reset it. */
    updatedById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    /** Their name as it was then, for the Settings screen's byline. */
    updatedBy: { type: String, default: null, trim: true },
  },
  { collection: BOOKING_CONFIRMATION_SETTINGS_COLLECTION, timestamps: true, versionKey: false },
);

export const BookingConfirmationSettingModel = model(
  'BookingConfirmationSetting',
  bookingConfirmationSettingSchema,
);
