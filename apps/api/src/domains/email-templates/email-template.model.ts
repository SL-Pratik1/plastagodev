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
