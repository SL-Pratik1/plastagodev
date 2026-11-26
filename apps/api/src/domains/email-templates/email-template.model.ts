import { EMAIL_TEMPLATE_KEYS } from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const EMAIL_TEMPLATES_COLLECTION = 'emailtemplates';

/**
 * An edited email (Matt, 2 Nov). Only edited ones are stored: an email with
 * no row here uses its built-in wording, and "Reset to default" deletes the
 * row.
 *
 * `key` names which email — one of a fixed list in the code, like a charge
 * code, because each email is sent by code that knows what it is for.
 */
const emailTemplateSchema = new Schema(
  {
    key: { type: String, required: true, enum: EMAIL_TEMPLATE_KEYS },
    subject: { type: String, default: '' },
    body: { type: String, required: true },
    buttonLabel: { type: String, default: null },
    /** Who saved it, as a name — shown on the Settings screen. */
    updatedBy: { type: String, required: true },
  },
  { collection: EMAIL_TEMPLATES_COLLECTION, timestamps: true, versionKey: false },
);

/** One edit per email — the read assumes it. */
emailTemplateSchema.index({ key: 1 }, { unique: true, name: 'email_template_key_unique' });

export const EmailTemplateModel = model('EmailTemplate', emailTemplateSchema);

export const EMAIL_SEND_SETTINGS_COLLECTION = 'emailsendsettings';

/**
 * How one email is SENT, apart from its wording (Matt, 16 Nov) — whether it is
 * sent at all, and whether a copy is kept in the sending mailbox's Sent Items.
 *
 * Its own collection, not a field on `emailtemplates`: that row exists only
 * while the wording is edited, and "Reset to default" deletes it — which must
 * not quietly undo a choice about copies. A row here exists once somebody has
 * flipped a switch; without one, the email does what it always did. A null
 * field is a switch nobody has touched — that email's default applies.
 */
const emailSendSettingSchema = new Schema(
  {
    key: { type: String, required: true, enum: EMAIL_TEMPLATE_KEYS },
    keepCopy: { type: Boolean, default: null },
    /** False: switched off — nothing is sent. Never false for a sign-in email. */
    enabled: { type: Boolean, default: null },
    /** REFERENCE → `users._id` — who last changed it. */
    updatedById: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    /** Their name as it was then, for the screen. */
    updatedBy: { type: String, required: true },
  },
  { collection: EMAIL_SEND_SETTINGS_COLLECTION, timestamps: true, versionKey: false },
);

/** One choice per email — the read assumes it. */
emailSendSettingSchema.index({ key: 1 }, { unique: true, name: 'email_send_setting_key_unique' });

export const EmailSendSettingModel = model('EmailSendSetting', emailSendSettingSchema);
