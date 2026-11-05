import { SMS_TEMPLATE_KEYS } from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const SMS_TEMPLATES_COLLECTION = 'smstemplates';

/**
 * An edited text message (Matt, 5 Nov). Only edited ones are stored: a text
 * with no row here uses its built-in wording, and "Reset to default" deletes
 * the row.
 *
 * `key` names which text — one of a fixed list in the code, like a charge
 * code, because each text is sent by code that knows what it is for. Its own
 * collection rather than a column on `emailtemplates`: an SMS key and an email
 * key can share a name ("job-booked") and mean different messages.
 */
const smsTemplateSchema = new Schema(
  {
    key: { type: String, required: true, enum: SMS_TEMPLATE_KEYS },
    body: { type: String, required: true },
    /** Who saved it, as a name — shown on the Settings screen. */
    updatedBy: { type: String, required: true },
  },
  { collection: SMS_TEMPLATES_COLLECTION, timestamps: true, versionKey: false },
);

/** One edit per text — the read assumes it. */
smsTemplateSchema.index({ key: 1 }, { unique: true, name: 'sms_template_key_unique' });

export const SmsTemplateModel = model('SmsTemplate', smsTemplateSchema);
