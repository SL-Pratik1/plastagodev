import type { EmailTemplateKey, EmailTemplateWrite } from '@plastago/shared';
import mongoose from 'mongoose';
import { EmailSendSettingModel, EmailTemplateModel } from './email-template.model.js';

export interface StoredEmailTemplate {
  key: EmailTemplateKey;
  subject: string;
  body: string;
  buttonLabel: string | null;
  updatedBy: string;
  updatedAt: Date;
}

export interface StoredSendSetting {
  key: EmailTemplateKey;
  /** Null: nobody has chosen. */
  keepCopy: boolean | null;
  enabled: boolean | null;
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

  /** Back to the built-in wording. Leaves the "Keep a copy" choice alone. */
  async remove(key: EmailTemplateKey): Promise<void> {
    await EmailTemplateModel.deleteOne({ key });
  },

  /** Every send choice anybody has made — on/off and keep a copy (16 Nov). */
  async listSendSettings(): Promise<StoredSendSetting[]> {
    const rows = await EmailSendSettingModel.find()
      .select({ _id: 0, key: 1, keepCopy: 1, enabled: 1, updatedBy: 1, updatedAt: 1 })
      .lean<Array<Omit<StoredSendSetting, 'keepCopy' | 'enabled'> & Partial<StoredSendSetting>>>();
    return rows.map((row) => ({
      ...row,
      keepCopy: row.keepCopy ?? null,
      enabled: row.enabled ?? null,
    }));
  },

  /** One switch, leaving the other as it was. */
  async saveSendSetting(
    key: EmailTemplateKey,
    change: { keepCopy: boolean } | { enabled: boolean },
    by: { userId: string; name: string },
  ): Promise<void> {
    await EmailSendSettingModel.updateOne(
      { key },
      {
        $set: {
          ...change,
          updatedById: new mongoose.Types.ObjectId(by.userId),
          updatedBy: by.name,
        },
      },
      { upsert: true },
    );
  },
};
