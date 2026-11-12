import type { Role } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from './helpers/fake-brands.js';
import { FREIGHT } from './helpers/fake-freight-items.js';

/**
 * Freight items (Matt, 2 Nov) — who may change them, and the two the system
 * books itself.
 */

const store = vi.hoisted(() => ({
  fake: null as null | ReturnType<
    typeof import('./helpers/fake-freight-items.js').createFakeFreightItemRepository
  >,
}));

vi.mock('../src/domains/freight-items/freight-item.repository.js', async () => {
  const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
  return {
    get freightItemRepository() {
      return store.fake?.repository;
    },
    createFakeFreightItemRepository,
  };
});

/* Brands: PlastaGo and EasyLift trade, BrickGo is archived (see fake-brands). */
vi.mock('../src/domains/brands/brand.repository.js', async () => {
  const { createFakeBrandRepository: make } = await import('./helpers/fake-brands.js');
  return { brandRepository: make().repository };
});

const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
const { freightItemService } = await import('../src/domains/freight-items/freight-item.service.js');

const as = (...roles: Role[]) => ({ roles });
const SUPER_ADMIN = as('super-admin');
const OPERATIONS = as('operations');
const OFFICE = as('office-staff');
const CUSTOMER = as('customer-administrator');

beforeEach(() => {
  store.fake = createFakeFreightItemRepository();
});

describe('who may do what', () => {
  it('lets the office read the list, switched-off items included', async () => {
    const items = await freightItemService.list(OFFICE);
    expect(items.map((item) => item.name)).toContain('Hook bin 10 m³');
  });

  it('keeps the list from customers — they book without choosing an item', async () => {
    await expect(freightItemService.list(CUSTOMER)).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ['a Super Admin', SUPER_ADMIN],
    ['Operations', OPERATIONS],
  ])('lets %s add an item', async (_who, caller) => {
    const item = await freightItemService.create({ name: 'Skip bin 6 m³', pricing: 'set-price', brandId: BRAND.plastago }, caller);
    expect(item).toMatchObject({ name: 'Skip bin 6 m³', pricing: 'set-price', role: null, archived: false });
  });

  it('refuses office staff a write', async () => {
    await expect(
      freightItemService.create({ name: 'Skip bin 6 m³', pricing: 'set-price', brandId: BRAND.plastago }, OFFICE),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('names', () => {
  it('refuses a second item with the same name, whatever its capitals', async () => {
    await expect(
      freightItemService.create({ name: 'HOOK BIN 5 M³', pricing: 'set-price', brandId: BRAND.plastago }, SUPER_ADMIN),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'name' }] });
  });

  it('lets an item keep its own name when only its pricing changes', async () => {
    const item = await freightItemService.update(
      FREIGHT.hookBin5,
      { name: 'Hook bin 5 m³', pricing: 'plasterboard-rate', brandId: BRAND.plastago },
      SUPER_ADMIN,
    );
    expect(item.pricing).toBe('plasterboard-rate');
  });
});

describe('the two system items', () => {
  it('can be renamed', async () => {
    const item = await freightItemService.update(
      FREIGHT.bagged,
      { name: 'Bagged plasterboard', pricing: 'plasterboard-rate', brandId: BRAND.plastago },
      SUPER_ADMIN,
    );
    expect(item).toMatchObject({ name: 'Bagged plasterboard', role: 'bagged' });
  });

  it('can never be given a set price — the portal books them from m² and bags', async () => {
    await expect(
      freightItemService.update(
        FREIGHT.handLoad,
        { name: 'Plasterboard — hand load', pricing: 'set-price', brandId: BRAND.plastago },
        SUPER_ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'pricing' }] });
  });

  it('can never be switched off', async () => {
    await expect(freightItemService.archive(FREIGHT.bagged, SUPER_ADMIN)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('are what the portal and call-ups book', async () => {
    expect((await freightItemService.forRole('bagged')).id).toBe(FREIGHT.bagged);
    expect((await freightItemService.forRole('hand-load')).id).toBe(FREIGHT.handLoad);
  });
});

describe('switching an item off', () => {
  it('stops it being booked, and switching it back on restores it', async () => {
    await freightItemService.archive(FREIGHT.hookBin15, SUPER_ADMIN);

    await expect(freightItemService.requireBookable(FREIGHT.hookBin15)).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'freightItemId' }],
    });

    await freightItemService.restore(FREIGHT.hookBin15, OPERATIONS);
    await expect(freightItemService.requireBookable(FREIGHT.hookBin15)).resolves.toMatchObject({
      archived: false,
    });
  });

  it('refuses to book an item that does not exist', async () => {
    await expect(
      freightItemService.requireBookable('0000000000000000000000dd'),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'freightItemId' }] });
  });

  it('says 404 when changing an item that does not exist', async () => {
    await expect(
      freightItemService.update(
        '0000000000000000000000dd',
        { name: 'Ghost', pricing: 'set-price', brandId: BRAND.plastago },
        SUPER_ADMIN,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});

/** Matt, 6 Nov: the freight item decides the brand on the invoice and certificate. */
describe('the brand an item invoices under', () => {
  it('is saved with the item', async () => {
    const item = await freightItemService.create(
      { name: 'Bricks — per pallet', pricing: 'set-price', brandId: BRAND.easylift },
      SUPER_ADMIN,
    );
    expect(item.brandId).toBe(BRAND.easylift);

    const moved = await freightItemService.update(
      item.id,
      { name: 'Bricks — per pallet', pricing: 'set-price', brandId: BRAND.plastago },
      OPERATIONS,
    );
    expect(moved.brandId).toBe(BRAND.plastago);
  });

  it.each([
    ['an archived brand', BRAND.brickgo],
    ['a brand that does not exist', '0000000000000000000000ee'],
  ])('refuses %s, naming the field', async (_what, brandId) => {
    await expect(
      freightItemService.create({ name: 'Bricks — per bag', pricing: 'set-price', brandId }, SUPER_ADMIN),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'brandId' }] });
    await expect(
      freightItemService.update(
        FREIGHT.hookBin5,
        { name: 'Hook bin 5 m³', pricing: 'set-price', brandId },
        SUPER_ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'brandId' }] });
  });

  it('will not switch an item back on under a brand archived while it was off', async () => {
    const item = await freightItemService.create(
      { name: 'Bricks — loose', pricing: 'set-price', brandId: BRAND.easylift },
      SUPER_ADMIN,
    );
    await freightItemService.archive(item.id, SUPER_ADMIN);
    store.fake?.items.set(item.id, { ...item, archived: true, brandId: BRAND.brickgo });

    await expect(freightItemService.restore(item.id, SUPER_ADMIN)).rejects.toMatchObject({
      status: 409,
    });
  });
});
