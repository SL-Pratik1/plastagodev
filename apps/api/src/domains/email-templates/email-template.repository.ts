import type { EmailTemplateKey, EmailTemplateWrite } from '@plastago/shared';
import { EmailTemplateModel } from './email-template.model.js';

export interface StoredEmailTemplate {
  key: EmailTemplateKey;
  subject: string;
  body: string;
  buttonLabel: string | null;
  updatedBy: string;
  updatedAt: Date;
}

export const emailTemplateRepository = {
  async list(): Promise<StoredEmailTemplate[]> {
    return EmailTemplateModel.find()
      .select({ _id: 0, key: 1, subject: 1, body: 1, buttonLabel: 1, updatedBy: 1, updatedAt: 1 })
      .lean<StoredEmailTemplate[]>();
  },

  async save(key: EmailTemplateKey, input: EmailTemplateWrite, by: string): Promise<void> {
    await EmailTemplateModel.updateOne(
      { key },
      {
        $set: {
          subject: input.subject,
          body: input.body,
          buttonLabel: input.buttonLabel,
          updatedBy: by,
        },
      },
      { upsert: true },
    );
  },

  /** Back to the built-in wording. */
  async remove(key: EmailTemplateKey): Promise<void> {
    await EmailTemplateModel.deleteOne({ key });
  },
};
