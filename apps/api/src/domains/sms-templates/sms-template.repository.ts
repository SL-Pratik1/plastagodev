import type { SmsTemplateKey } from '@plastago/shared';
import mongoose from 'mongoose';
import { SmsSendSettingModel, SmsTemplateModel } from './sms-template.model.js';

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

  /** The texts somebody has switched off (16 Nov). */
  async listSwitchedOff(): Promise<SmsTemplateKey[]> {
    const rows = await SmsSendSettingModel.find({ enabled: false }, { _id: 0, key: 1 }).lean<
      Array<{ key: SmsTemplateKey }>
    >();
    return rows.map((row) => row.key);
  },

  async saveEnabled(
    key: SmsTemplateKey,
    enabled: boolean,
    by: { userId: string; name: string },
  ): Promise<void> {
    await SmsSendSettingModel.updateOne(
      { key },
      {
        $set: {
          enabled,
          updatedById: new mongoose.Types.ObjectId(by.userId),
          updatedBy: by.name,
        },
      },
      { upsert: true },
    );
  },
};
