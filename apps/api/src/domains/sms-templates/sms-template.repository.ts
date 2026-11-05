import type { SmsTemplateKey } from '@plastago/shared';
import { SmsTemplateModel } from './sms-template.model.js';

export interface StoredSmsTemplate {
  key: SmsTemplateKey;
  body: string;
  updatedBy: string;
  updatedAt: Date;
}

export const smsTemplateRepository = {
  async list(): Promise<StoredSmsTemplate[]> {
    return SmsTemplateModel.find()
      .select({ _id: 0, key: 1, body: 1, updatedBy: 1, updatedAt: 1 })
      .lean<StoredSmsTemplate[]>();
  },

  async save(key: SmsTemplateKey, body: string, by: string): Promise<void> {
    await SmsTemplateModel.updateOne(
      { key },
      { $set: { body, updatedBy: by } },
      { upsert: true, runValidators: true },
    );
  },

  /** Back to the built-in wording. */
  async remove(key: SmsTemplateKey): Promise<void> {
    await SmsTemplateModel.deleteOne({ key });
  },
};
