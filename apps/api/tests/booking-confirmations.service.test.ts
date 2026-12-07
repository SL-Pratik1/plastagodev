import {
  DEFAULT_BOOKING_CONFIRMATIONS,
  type AdditionalServiceSetting,
  type BookingConfirmationWrite,
  type Role,
} from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/lib/app-error.js';

/**
 * "Confirm before you book" (client, 7 Dec) — who may word the box, what an
 * edit is held to, and which fees each customer's box quotes.
 */

type Stored = Record<string, string | null>;

const store = vi.hoisted(() => ({
  row: null as null | { text: Stored; updatedBy: string | null; updatedAt: Date | null },
  saves: [] as Array<{ text: Stored; by: { userId: string; name: string } }>,
  /** accountId → rateCardId */
  accounts: new Map<string, string>(),
  /** code → standard charge, as Settings holds it */
  services: new Map<string, { value: string; kind: 'fixed' | 'percentage'; active: boolean }>(),
  /** `${rateCardId}:${code}` → the card's own price */
  cardPrices: new Map<string, string>(),
  lookups: [] as Array<{ code: string; rateCardId: string | null }>,
}));

vi.mock('../src/domains/booking-confirmations/booking-confirmation.repository.js', () => ({
  bookingConfirmationRepository: {
    read: () => Promise.resolve(store.row),
    save: (text: Stored, by: { userId: string; name: string }) => {
      store.saves.push({ text, by });
      store.row = { text, updatedBy: by.name, updatedAt: new Date('2026-12-07T01:00:00Z') };
      return Promise.resolve();
    },
    accountRateCardId: (accountId: string) =>
      Promise.resolve(store.accounts.get(accountId) ?? null),
  },
}));

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    findAdditionalServiceForCard: (code: string, rateCardId: string | null) => {
      store.lookups.push({ code, rateCardId });
      const standard = store.services.get(code);
      if (!standard) return Promise.resolve(null);
      const own = rateCardId ? store.cardPrices.get(`${rateCardId}:${code}`) : undefined;
      return Promise.resolve({
        code,
        label: code,
        kind: standard.kind,
        value: own ?? standard.value,
        active: standard.active,
      } as Partial<AdditionalServiceSetting> as AdditionalServiceSetting);
    },
  },
}));

const { bookingConfirmationService } =
  await import('../src/domains/booking-confirmations/booking-confirmation.service.js');

const ADMIN = {
  userId: '0000000000000000000000a1',
  name: 'Matt',
  roles: ['super-admin'] as Role[],
  accountId: null,
};
const OPERATIONS = { ...ADMIN, name: 'Renee', roles: ['operations'] as Role[] };
const CUSTOMER = {
  userId: '0000000000000000000000c1',
  name: 'Dana',
  roles: ['customer-administrator'] as Role[],
  accountId: 'acc000000000000000000001',
};
const SUPERVISOR = {
  ...CUSTOMER,
  userId: '0000000000000000000000c2',
  name: 'Sam',
  roles: ['customer-site-supervisor'] as Role[],
};

const EDITED: BookingConfirmationWrite = {
  ...DEFAULT_BOOKING_CONFIRMATIONS,
  title: 'Before you book',
  readyHint: '',
  cleanHint: 'Mixed loads are charged {contaminationFee} and photographed.',
};

beforeEach(() => {
  store.row = null;
  store.saves = [];
  store.lookups = [];
  store.accounts = new Map([[CUSTOMER.accountId, 'card00000000000000000001']]);
  store.services = new Map([
    ['futile-pickup', { value: '120.00', kind: 'fixed', active: true }],
    ['contamination', { value: '90.00', kind: 'fixed', active: true }],
  ]);
  store.cardPrices = new Map();
});

async function refusal(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('reading the wording in Settings', () => {
  it('is the shipped wording, with the standard fees, before anybody saves', async () => {
    const settings = await bookingConfirmationService.get(ADMIN);
    expect(settings.current).toEqual(DEFAULT_BOOKING_CONFIRMATIONS);
    expect(settings.defaults).toEqual(DEFAULT_BOOKING_CONFIRMATIONS);
    expect(settings.isDefault).toBe(true);
    expect(Object.values(settings.customised).some(Boolean)).toBe(false);
    expect(settings.standardFees).toEqual({ futileFee: '120.00', contaminationFee: '90.00' });
    expect(settings.updatedBy).toBeNull();
    expect(settings.updatedAt).toBeNull();
    // The standard prices: no card named.
    expect(store.lookups.every((lookup) => lookup.rateCardId === null)).toBe(true);
  });

  it('is refused to anyone but a super admin', async () => {
    const error = await refusal(bookingConfirmationService.get(OPERATIONS));
    expect(error.status).toBe(403);
    expect((await refusal(bookingConfirmationService.get(CUSTOMER))).status).toBe(403);
  });
});

describe('saving the wording', () => {
  it('stores only the pieces that differ from the default, and says who saved', async () => {
    const saved = await bookingConfirmationService.save(EDITED, ADMIN);

    expect(store.saves).toHaveLength(1);
    expect(store.saves[0]?.text).toEqual({
      title: 'Before you book',
      intro: null,
      readyLabel: null,
      // Emptied on purpose — an empty hint is an edit, not the default.
      readyHint: '',
      accessLabel: null,
      accessHint: null,
      cleanLabel: null,
      cleanHint: 'Mixed loads are charged {contaminationFee} and photographed.',
    });
    expect(store.saves[0]?.by).toEqual({ userId: ADMIN.userId, name: 'Matt' });

    expect(saved.current).toEqual(EDITED);
    expect(saved.isDefault).toBe(false);
    expect(saved.customised).toEqual({
      title: true,
      intro: false,
      readyLabel: false,
      readyHint: true,
      accessLabel: false,
      accessHint: false,
      cleanLabel: false,
      cleanHint: true,
    });
    expect(saved.updatedBy).toBe('Matt');
    expect(saved.updatedAt).toBe('2026-12-07T01:00:00.000Z');
  });

  it('saving the default wording word for word leaves every piece on its default', async () => {
    const saved = await bookingConfirmationService.save(
      { ...DEFAULT_BOOKING_CONFIRMATIONS },
      ADMIN,
    );
    expect(Object.values(store.saves[0]?.text ?? {}).every((value) => value === null)).toBe(true);
    expect(saved.isDefault).toBe(true);
  });

  it('refuses an unknown placeholder with a 422 on that field, naming it and the allowed ones', async () => {
    const error = await refusal(
      bookingConfirmationService.save({ ...EDITED, accessHint: 'Costs {fee} if not' }, ADMIN),
    );
    expect(error.status).toBe(422);
    expect(error.issues).toEqual([
      {
        path: 'accessHint',
        message:
          '{fee} is not something this box can fill in — use {futileFee} or {contaminationFee}',
      },
    ]);
    expect(error.message).toContain('{fee}');
    expect(store.saves).toHaveLength(0);
  });

  it('refuses a box with no title or an empty label', async () => {
    const error = await refusal(
      bookingConfirmationService.save({ ...EDITED, title: '', cleanLabel: '   ' }, ADMIN),
    );
    expect(error.status).toBe(422);
    expect(error.issues?.map((issue) => issue.path)).toEqual(['title', 'cleanLabel']);
    expect(store.saves).toHaveLength(0);
  });

  it('is refused to anyone but a super admin, before anything is checked or stored', async () => {
    const error = await refusal(bookingConfirmationService.save(EDITED, OPERATIONS));
    expect(error.status).toBe(403);
    expect(error.message).toBe('Only a super admin can change the booking form’s confirmations');
    expect(store.saves).toHaveLength(0);
  });
});

describe('reset to default', () => {
  it('puts every piece back on the shipped wording and keeps who did it', async () => {
    await bookingConfirmationService.save(EDITED, ADMIN);
    const reset = await bookingConfirmationService.reset({ ...ADMIN, name: 'Pratik' });

    expect(Object.values(store.saves[1]?.text ?? {}).every((value) => value === null)).toBe(true);
    expect(reset.current).toEqual(DEFAULT_BOOKING_CONFIRMATIONS);
    expect(reset.isDefault).toBe(true);
    expect(reset.updatedBy).toBe('Pratik');
  });

  it('is refused to anyone but a super admin', async () => {
    expect((await refusal(bookingConfirmationService.reset(OPERATIONS))).status).toBe(403);
    expect(store.saves).toHaveLength(0);
  });
});

describe('the box as a customer reads it', () => {
  it('quotes the standard fees when their card has no price of its own', async () => {
    const box = await bookingConfirmationService.forPortal(CUSTOMER);

    expect(box.intro).toContain('a $120 futile fee applies.');
    expect(box.cleanHint).toBe(
      'Contaminated loads carry a $90 charge and are photographed on site.',
    );
    expect(box.futileFee).toBe('120.00');
    expect(box.contaminationFee).toBe('90.00');
    expect(box.futileFeeDisplay).toBe('$120');
    expect(box.contaminationFeeDisplay).toBe('$90');
    // Asked on THEIR card, which fell back to the standard price.
    expect(store.lookups).toEqual([
      { code: 'futile-pickup', rateCardId: 'card00000000000000000001' },
      { code: 'contamination', rateCardId: 'card00000000000000000001' },
    ]);
  });

  it('quotes their card’s own price where it has one', async () => {
    store.cardPrices.set('card00000000000000000001:futile-pickup', '97.50');
    store.cardPrices.set('card00000000000000000001:contamination', '150.00');

    const box = await bookingConfirmationService.forPortal(CUSTOMER);

    expect(box.intro).toContain('a $97.50 futile fee applies.');
    expect(box.cleanHint).toContain('carry a $150 charge');
    expect(box.futileFee).toBe('97.50');
    expect(box.contaminationFeeDisplay).toBe('$150');
  });

  it('shows a site supervisor the same amounts as their administrator', async () => {
    const admin = await bookingConfirmationService.forPortal(CUSTOMER);
    const supervisor = await bookingConfirmationService.forPortal(SUPERVISOR);
    expect(supervisor).toEqual(admin);
    expect(supervisor.futileFeeDisplay).toBe('$120');
  });

  it('reads the saved wording, with their fees in it', async () => {
    await bookingConfirmationService.save(EDITED, ADMIN);
    store.cardPrices.set('card00000000000000000001:contamination', '95.00');

    const box = await bookingConfirmationService.forPortal(CUSTOMER);
    expect(box.title).toBe('Before you book');
    expect(box.readyHint).toBe('');
    expect(box.cleanHint).toBe('Mixed loads are charged $95 and photographed.');
    // A piece nobody edited is still the default.
    expect(box.accessLabel).toBe(DEFAULT_BOOKING_CONFIRMATIONS.accessLabel);
  });

  it('leaves the amount out — never "$0" — where a charge is missing, off or a percentage', async () => {
    store.services.delete('futile-pickup');
    store.services.set('contamination', { value: '90.00', kind: 'fixed', active: false });

    const box = await bookingConfirmationService.forPortal(CUSTOMER);
    expect(box.intro).toContain('one of them is not true, a futile fee applies.');
    expect(box.cleanHint).toBe('Contaminated loads carry a charge and are photographed on site.');
    expect(box.futileFee).toBeNull();
    expect(box.contaminationFee).toBeNull();
    expect(box.futileFeeDisplay).toBeNull();
    expect(box.contaminationFeeDisplay).toBeNull();

    store.services.set('contamination', { value: '10', kind: 'percentage', active: true });
    expect((await bookingConfirmationService.forPortal(CUSTOMER)).contaminationFee).toBeNull();
  });

  it('treats a zero price on their card as no amount to quote', async () => {
    store.cardPrices.set('card00000000000000000001:futile-pickup', '0.00');
    const box = await bookingConfirmationService.forPortal(CUSTOMER);
    expect(box.futileFee).toBe('0.00');
    expect(box.futileFeeDisplay).toBeNull();
    expect(box.intro).toContain('a futile fee applies.');
  });

  it('gives the office, which has no card, the standard prices', async () => {
    const box = await bookingConfirmationService.forPortal(OPERATIONS);
    expect(box.futileFeeDisplay).toBe('$120');
    expect(store.lookups.every((lookup) => lookup.rateCardId === null)).toBe(true);
  });

  it('falls back to the standard prices for an account it cannot find', async () => {
    const box = await bookingConfirmationService.forPortal({
      ...CUSTOMER,
      accountId: 'acc0000000000000000000ff',
    });
    expect(box.futileFeeDisplay).toBe('$120');
    expect(store.lookups.every((lookup) => lookup.rateCardId === null)).toBe(true);
  });
});
