import { VEHICLE_EXPENSE_KINDS, VEHICLE_TYPES } from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const VEHICLES_COLLECTION = 'vehicles';
export const VEHICLE_EXPENSES_COLLECTION = 'vehicleexpenses';
export const VEHICLE_CHOICES_COLLECTION = 'vehiclechoices';

/**
 * A vehicle (M9.7 · F43).
 *
 * ── What is stored here and what is derived ───────────────────────────────
 * Matt's own framing: the odometer and the expenses go IN, and cost per
 * kilometre comes OUT. So nothing on this document is a cost figure — the
 * totals, the cost per kilometre, the last service date and both expiry badges
 * are all computed from the expense log.
 *
 * ⚠️ Letting anyone type a cost per kilometre would be the fastest way to make
 * the one number this whole screen exists to produce untrustworthy.
 */
const vehicleSchema = new Schema(
  {
    /** The plate. Uppercased, because a driver typing `bq12ab` means the same. */
    rego: { type: String, required: true, trim: true, uppercase: true },
    /** What the office calls it — "Isuzu FVZ crane truck". */
    label: { type: String, required: true, trim: true },
    type: { type: String, required: true, enum: VEHICLE_TYPES },

    make: { type: String, required: false, default: '', trim: true },
    model: { type: String, required: false, default: '', trim: true },
    year: { type: Number, default: null, min: 1980, max: 2100 },

    /**
     * The current reading.
     *
     * Moved forward by an expense that records a higher one — an expense
     * carries its own odometer (see below), and the newest of those IS the
     * current reading. Storing it separately means the truck's own screen and
     * its expense log can disagree, so this only ever moves up.
     */
    odometerKm: { type: Number, required: true, min: 0, default: 0 },

    /**
     * In service, or off the road.
     *
     * ⚠️ Never a delete. A truck that did 400 jobs last year has to stay
     * attributable — the same rule as a suspended user.
     */
    active: { type: Boolean, required: true, default: true },

    /**
     * REFERENCE → `users._id` — the driver it is paired with.
     *
     * Was the driver's NAME until 5 Nov, which broke on two drivers with one
     * name and on a renamed one. `migrateVehicleLinks` moved every pairing it
     * could match to exactly one driver. The name shown on screens is read
     * from the user, so it is always the current one.
     *
     * One-to-one — assigning a driver here clears them elsewhere.
     *
     * ⚠️ Superseded by the daily choice (`vehiclechoices`) — the console no
     * longer sets it. Still read as a fallback, so a driver app build without
     * the vehicle picker keeps finding its truck.
     */
    assignedDriverId: { type: Schema.Types.ObjectId, default: null, ref: 'User' },

    /* ── Registration (F43) ──────────────────────────────────────────── */
    registrationExpiresOn: { type: String, required: true },
    /** 12 / 6 / 3 months. The renewal rolls the date forward by this. */
    registrationPeriodMonths: { type: Number, required: true, min: 1, max: 12, default: 12 },
    /**
     * Every renewal logged from the console, with the length chosen for it.
     *
     * Matt, 21 Oct: the length "can vary" from one renewal to the next, so it is
     * kept with each renewal rather than only as the current setting above.
     */
    registrationRenewals: {
      type: [
        {
          _id: false,
          renewedAt: { type: Date, required: true },
          /** REFERENCE → `users._id` — who logged it. */
          renewedById: { type: Schema.Types.ObjectId, default: null, ref: 'User' },
          /** Their name at the time, frozen for display. */
          renewedBy: { type: String, required: true, trim: true },
          periodMonths: { type: Number, required: true, min: 1, max: 12 },
          fromExpiry: { type: String, required: true },
          toExpiry: { type: String, required: true },
        },
      ],
      default: [],
    },

    /**
     * W113 — when the next service is booked. The allocator's job.
     *
     * Distinct from the LAST service, which is derived from the expense log:
     * this is a plan, that is a fact, and conflating them means a truck that
     * was serviced yesterday still shows as due.
     */
    nextServiceDueOn: { type: String, default: null },

    purchasedOn: { type: String, default: null },
    notes: { type: String, required: false, default: '', trim: true },
  },
  { collection: VEHICLES_COLLECTION, timestamps: true, versionKey: false },
);

/** One vehicle per plate. Two rows for one truck makes its history unreadable. */
vehicleSchema.index({ rego: 1 }, { unique: true, name: 'rego_unique' });

/** The fleet list — in-service first, then by plate. */
vehicleSchema.index({ active: -1, rego: 1 }, { name: 'active_rego' });

/**
 * ⚠️ The expiry sweep that produces the reminder (M9.8).
 *
 * Registration is the one that grounds a truck legally, so it is indexed on its
 * own rather than being found by a scan the day somebody remembers to look.
 */
vehicleSchema.index({ registrationExpiresOn: 1 }, { name: 'rego_expiry' });
vehicleSchema.index({ nextServiceDueOn: 1 }, { name: 'service_due' });

/**
 * Finding the truck a driver is paired with. A new name: the old
 * `assigned_driver` index was on the name and is dropped by the migration.
 */
vehicleSchema.index({ assignedDriverId: 1 }, { name: 'assigned_driver_id' });

export const VehicleModel = model('Vehicle', vehicleSchema);

/**
 * One expense against a vehicle (F43).
 *
 * Matt's own example: *"At 49,000 km it went in for a service, what the service
 * description was — A service, B service — and the price."*
 *
 * ⚠️ `odometerKm` is REQUIRED and lives on the expense, not just on the
 * vehicle. That pairing is what makes cost per kilometre computable at all: an
 * expense with no reading contributes a cost with no distance to divide it by,
 * which silently skews the figure rather than failing loudly.
 */
const vehicleExpenseSchema = new Schema(
  {
    /** REFERENCE → `vehicles._id`. */
    vehicleId: { type: Schema.Types.ObjectId, required: true, ref: 'Vehicle' },

    /** A calendar day, not an instant — an invoice is dated, not timestamped. */
    incurredOn: { type: String, required: true },
    odometerKm: { type: Number, required: true, min: 0 },
    kind: { type: String, required: true, enum: VEHICLE_EXPENSE_KINDS },

    /**
     * Free text on purpose — "A service", "B service".
     *
     * No parts/labour split, deliberately: PlastaGo receives one invoice with
     * one number on it, and a breakdown nobody has would be a form field
     * somebody guesses at.
     */
    description: { type: String, required: true, trim: true },

    /** `Decimal128`, never a float (§6A.10 #1). Cost per km divides this. */
    amountExGst: { type: Schema.Types.Decimal128, required: true },
    supplier: { type: String, default: null, trim: true },

    /** Who entered it. The expense log is an audit trail as well as a total. */
    recordedBy: { type: String, required: true, trim: true },
  },
  { collection: VEHICLE_EXPENSES_COLLECTION, timestamps: true, versionKey: false },
);

/** The vehicle's own log, newest first — and the basis of every total. */
vehicleExpenseSchema.index({ vehicleId: 1, incurredOn: -1 }, { name: 'vehicle_incurred' });

/** The last service, which the list badge is derived from. */
vehicleExpenseSchema.index({ vehicleId: 1, kind: 1, incurredOn: -1 }, { name: 'vehicle_kind' });

export const VehicleExpenseModel = model('VehicleExpense', vehicleExpenseSchema);

/**
 * The vehicle a driver chose for one day (Matt, 21 Oct).
 *
 * *"Rather than assign vehicles, drivers should select the vehicle they are
 * driving that day and complete pre-start from there."* The pre-start, defects
 * and tip-off of that day are filed against this vehicle.
 */
const vehicleChoiceSchema = new Schema(
  {
    /** A Sydney calendar day. */
    date: { type: String, required: true },
    /** REFERENCE → `vehicles._id`. */
    vehicleId: { type: Schema.Types.ObjectId, required: true, ref: 'Vehicle' },
    /** REFERENCE → `users._id`, plus the name the vehicle page shows. */
    driverId: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    driverName: { type: String, required: true, trim: true },
  },
  { collection: VEHICLE_CHOICES_COLLECTION, timestamps: true, versionKey: false },
);

/** One driver per vehicle per day — the second driver is told who has it. */
vehicleChoiceSchema.index({ date: 1, vehicleId: 1 }, { unique: true, name: 'day_vehicle_unique' });

/** One vehicle per driver per day. Choosing again moves them to the new one. */
vehicleChoiceSchema.index({ date: 1, driverId: 1 }, { unique: true, name: 'day_driver_unique' });

export const VehicleChoiceModel = model('VehicleChoice', vehicleChoiceSchema);
