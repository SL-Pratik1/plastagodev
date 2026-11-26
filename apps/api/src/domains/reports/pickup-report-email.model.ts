import { PICKUP_REPORT_SEND_STATUSES } from '@plastago/shared';
import { Schema, model } from 'mongoose';

/**
 * The monthly pickup report, emailed (Matt, 16 Nov: "Need a way to setup
 * monthly pickup volumes reports to be automatically emailed to customers on
 * the 1st of the month for the previous month").
 *
 * Two collections, both by reference to the account:
 *  • `pickupreportsettings` — one row per customer that has ever been set up:
 *    on or off, where it goes, which freight items it covers.
 *  • `pickupreportsends` — one row per send, automatic or pressed by the
 *    office. The automatic one is unique per customer per month, which is what
 *    stops a restart, a deploy or a second server sending it twice.
 */
export const PICKUP_REPORT_SETTINGS_COLLECTION = 'pickupreportsettings';
export const PICKUP_REPORT_SENDS_COLLECTION = 'pickupreportsends';

const pickupReportSettingSchema = new Schema(
  {
    /** REFERENCE → `accounts._id`. */
    accountId: { type: Schema.Types.ObjectId, required: true, ref: 'Account' },
    enabled: { type: Boolean, required: true, default: false },
    /** Typed in by the office. Empty: the customer's Accounts contact. */
    emails: { type: [String], default: [] },
    /** REFERENCES → `freightitems._id`. Empty: every item. */
    freightItemIds: { type: [Schema.Types.ObjectId], ref: 'FreightItem', default: [] },
    /** REFERENCE → `users._id` — who last changed it. */
    updatedById: { type: Schema.Types.ObjectId, default: null, ref: 'User' },
    updatedBy: { type: String, default: null, trim: true },
  },
  { collection: PICKUP_REPORT_SETTINGS_COLLECTION, timestamps: true, versionKey: false },
);

pickupReportSettingSchema.index({ accountId: 1 }, { unique: true, name: 'one_per_account' });
pickupReportSettingSchema.index({ enabled: 1 }, { name: 'turned_on' });

export const PickupReportSettingModel = model('PickupReportSetting', pickupReportSettingSchema);

const pickupReportSendSchema = new Schema(
  {
    /** REFERENCE → `accounts._id`. */
    accountId: { type: Schema.Types.ObjectId, required: true, ref: 'Account' },
    /** The month the report covers, `2026-11`. */
    month: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    trigger: { type: String, required: true, enum: ['schedule', 'office'] },
    status: { type: String, required: true, enum: PICKUP_REPORT_SEND_STATUSES },
    /** Who it reached. */
    recipients: { type: [String], default: [] },
    pickups: { type: Number, required: true, default: 0 },
    /** REFERENCE → `users._id` — who pressed "Send now"; null for the automatic send. */
    byId: { type: Schema.Types.ObjectId, default: null, ref: 'User' },
    by: { type: String, default: null, trim: true },
    /** What went wrong, or why nothing was sent. */
    note: { type: String, default: null },
  },
  { collection: PICKUP_REPORT_SENDS_COLLECTION, timestamps: true, versionKey: false },
);

/** ⚠️ The once-only guarantee for the automatic send. Office sends are not limited. */
pickupReportSendSchema.index(
  { accountId: 1, month: 1 },
  {
    unique: true,
    partialFilterExpression: { trigger: 'schedule' },
    name: 'one_automatic_send_per_month',
  },
);
pickupReportSendSchema.index({ accountId: 1, createdAt: -1 }, { name: 'sends_newest' });

export const PickupReportSendModel = model('PickupReportSend', pickupReportSendSchema);
