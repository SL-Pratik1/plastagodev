import { BOOKING_CONFIRMATION_FIELDS, type BookingConfirmationField } from '@plastago/shared';
import mongoose from 'mongoose';
import { AccountModel } from '../accounts/account.model.js';
import {
  BOOKING_CONFIRMATION_SETTINGS_ID,
  BookingConfirmationSettingModel,
} from './booking-confirmation.model.js';

/** Each piece as stored — null where it is on its default. */
export type StoredBookingConfirmationText = Record<BookingConfirmationField, string | null>;

export interface StoredBookingConfirmations {
  text: StoredBookingConfirmationText;
  updatedBy: string | null;
  updatedAt: Date | null;
}

type RawRow = Partial<Record<BookingConfirmationField, string | null>> & {
  updatedBy?: string | null;
  updatedAt?: Date | null;
};

/**
 * The only file in this domain that touches Mongoose.
 *
 * One row, read whole and written whole: the Settings screen always sends all
 * eight pieces, so there is no partial update to get wrong.
 */
export const bookingConfirmationRepository = {
  /** Null until somebody first saves — every piece is then on its default. */
  async read(): Promise<StoredBookingConfirmations | null> {
    const row = await BookingConfirmationSettingModel.findById(
      BOOKING_CONFIRMATION_SETTINGS_ID,
    ).lean<RawRow>();
    if (!row) return null;
    return {
      text: Object.fromEntries(
        BOOKING_CONFIRMATION_FIELDS.map((field) => [field, row[field] ?? null]),
      ) as StoredBookingConfirmationText,
      updatedBy: row.updatedBy ?? null,
      updatedAt: row.updatedAt ?? null,
    };
  },

  /**
   * All eight pieces at once — a null puts that piece back on its default.
   * "Reset to default" is this with eight nulls, so the byline still says who
   * did it.
   */
  async save(
    text: StoredBookingConfirmationText,
    by: { userId: string; name: string },
  ): Promise<void> {
    await BookingConfirmationSettingModel.updateOne(
      { _id: BOOKING_CONFIRMATION_SETTINGS_ID },
      {
        $set: {
          ...text,
          updatedById: mongoose.isValidObjectId(by.userId)
            ? new mongoose.Types.ObjectId(by.userId)
            : null,
          updatedBy: by.name,
        },
      },
      { upsert: true },
    );
  },

  /**
   * The rate card an account is priced on — the one whose own prices for the
   * futile and contamination charges the box quotes. Null for an account that
   * does not exist (the standard prices then apply).
   *
   * A projection of the account, not `accountRepository.findById`: that read
   * also loads contacts, terms and job counts, and the booking form asks this
   * on every visit.
   */
  async accountRateCardId(accountId: string): Promise<string | null> {
    if (!mongoose.isValidObjectId(accountId)) return null;
    const account = await AccountModel.findById(accountId, { rateCardId: 1 }).lean<{
      rateCardId?: mongoose.Types.ObjectId | null;
    }>();
    return account?.rateCardId ? String(account.rateCardId) : null;
  },
};
