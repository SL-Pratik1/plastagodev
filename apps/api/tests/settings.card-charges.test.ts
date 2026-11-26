import type { Role } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FREIGHT } from './helpers/fake-freight-items.js';
import { ZONE, createFakeSettingsRepository } from './helpers/fake-settings.js';

/**
 * Additional charges on the rate card (Matt, 16 Nov: "Additional Charges need
 * to be on the rate card so they can be different for different customers").
 *
 * A card can price any charge its own way; a charge it leaves blank costs the
 * standard price. Every way a charge reaches a job reads the same lookup.
 */

let repo: ReturnType<typeof createFakeSettingsRepository>;

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return repo.repository;
  },
}));

vi.mock('../src/domains/freight-items/freight-item.repository.js', async () => {
  const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
  return { freightItemRepository: createFakeFreightItemRepository().repository };
});

const { settingsService } = await import('../src/domains/settings/settings.service.js');
const { pricingService } = await import('../src/domains/settings/pricing.service.js');

const ADMIN = { roles: ['super-admin'] as Role[], accountId: null, name: 'Matt' };
const OPS = { roles: ['operations'] as Role[], accountId: null, name: 'Renee' };
const OFFICE = { roles: ['office-staff'] as Role[], accountId: null, name: 'Olive' };

const WISDOM = '6a000000000000000000a150';
const OTHER = '6a0000000000000000000a01';
const WISDOM_JOB = '6b0000000000000000000001';
const OTHER_JOB = '6b0000000000000000000002';

beforeEach(() => {
  repo = createFakeSettingsRepository();
});

describe('a card’s own charge prices', () => {
  it('prices a charge the card’s way, and every other card the standard way', async () => {
    await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'contamination', value: '150.00' }] },
      ADMIN,
    );

    repo.setChargeCard(WISDOM_JOB, WISDOM);
    repo.setChargeCard(OTHER_JOB, OTHER);
    const wisdom = await pricingService.priceAdditionalService('contamination', {
      jobId: WISDOM_JOB,
    });
    const other = await pricingService.priceAdditionalService('contamination', {
      jobId: OTHER_JOB,
    });
    const noCard = await pricingService.priceAdditionalService('contamination');

    expect(wisdom.amountExGst).toBe('150.00');
    expect(other.amountExGst).toBe('90.00');
    expect(noCard.amountExGst).toBe('90.00');
  });

  it('multiplies the card’s price by the quantity', async () => {
    await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'extra-bags', value: '25.00' }] },
      ADMIN,
    );

    repo.setChargeCard(WISDOM_JOB, WISDOM);
    const priced = await pricingService.priceAdditionalService('extra-bags', {
      jobId: WISDOM_JOB,
      quantity: 3,
    });
    expect(priced.amountExGst).toBe('75.00');
  });

  it('reads a percentage charge’s card price as a percentage', async () => {
    await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'fuel-levy-percent', value: '5' }] },
      ADMIN,
    );

    repo.setChargeCard(WISDOM_JOB, WISDOM);
    const priced = await pricingService.priceAdditionalService('fuel-levy-percent', {
      jobId: WISDOM_JOB,
      baseAmount: '400.00',
    });
    expect(priced.amountExGst).toBe('20.00');
  });

  it('prices recycling bags in a quote from the customer’s card', async () => {
    await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'recycling-bags', value: '25.00' }] },
      ADMIN,
    );

    const quote = await pricingService.quote({
      freightItemId: FREIGHT.bagged,
      itemQuantity: 1,
      rateCardId: WISDOM,
      zoneId: ZONE.sydney,
      expectedAreaM2: 0,
      bagCount: 2,
      onDate: '2026-06-15',
    });

    expect(quote.lines.find((line) => line.code === 'recycling-bags')).toMatchObject({
      quantity: 2,
      unitRate: '25.00',
      amount: '50.00',
    });
  });

  it('goes back to the standard price when the card’s price is cleared', async () => {
    await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'contamination', value: '150.00' }] },
      ADMIN,
    );
    const cleared = await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'contamination', value: null }] },
      ADMIN,
    );

    expect(cleared.servicePrices).toEqual([]);
    repo.setChargeCard(WISDOM_JOB, WISDOM);
    const priced = await pricingService.priceAdditionalService('contamination', {
      jobId: WISDOM_JOB,
    });
    expect(priced.amountExGst).toBe('90.00');
  });

  it('shows on the card in Settings', async () => {
    const card = await settingsService.setRateCardServicePrices(
      WISDOM,
      { prices: [{ code: 'contamination', value: '150.00' }] },
      OPS,
    );
    expect(card.servicePrices).toEqual([{ code: 'contamination', value: '150.00' }]);
  });
});

describe('what is refused', () => {
  it('is for the people who manage rate cards', async () => {
    await expect(
      settingsService.setRateCardServicePrices(
        WISDOM,
        { prices: [{ code: 'contamination', value: '150.00' }] },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a charge that does not exist, and the one that is never billed', async () => {
    for (const code of ['no-such-charge', 'extra-load-time']) {
      await expect(
        settingsService.setRateCardServicePrices(
          WISDOM,
          { prices: [{ code, value: '10.00' }] },
          ADMIN,
        ),
      ).rejects.toMatchObject({ status: 422 });
    }
  });

  it('refuses a percentage over 100, and a charge listed twice', async () => {
    await expect(
      settingsService.setRateCardServicePrices(
        WISDOM,
        { prices: [{ code: 'fuel-levy-percent', value: '150' }] },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      settingsService.setRateCardServicePrices(
        WISDOM,
        {
          prices: [
            { code: 'contamination', value: '150.00' },
            { code: 'contamination', value: '160.00' },
          ],
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a card that does not exist', async () => {
    await expect(
      settingsService.setRateCardServicePrices(
        '6a00000000000000000000ff',
        { prices: [] },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
