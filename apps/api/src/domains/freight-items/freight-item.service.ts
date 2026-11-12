import {
  OFFICE_ROLES,
  type FreightItem,
  type FreightItemRole,
  type FreightItemWrite,
  type Role,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { brandRepository } from '../brands/brand.repository.js';
import { freightItemRepository } from './freight-item.repository.js';

const log = logger.child({ module: 'freight-items' });

/**
 * Freight items (Matt, 2 Nov) — add, rename, reprice and switch off what a
 * pickup can collect.
 *
 * ── Who may do what ─────────────────────────────────────────────────────────
 * The office READS them: Create job lists them. Super Admin and Operations
 * WRITE them — the same people who edit rate cards, because an item is only
 * worth adding once it has prices there. The route says so and this says it
 * again (§6A double gate). Customers book bagged or hand load without seeing
 * the list, so they cannot read it.
 *
 * ── The two system items ────────────────────────────────────────────────────
 * Bagged and hand-load plasterboard are booked by the system itself (the
 * portal, emailed call-ups, the driver's "what to expect"). They can be
 * renamed, never switched off or moved to a set price — either would break a
 * booking the customer makes without choosing an item at all.
 */

export interface Caller {
  roles: readonly Role[];
}

const WRITERS = new Set<Role>(['super-admin', 'operations']);
const OFFICE = new Set<Role>(OFFICE_ROLES);

export const freightItemService = {
  async list(caller: Caller): Promise<FreightItem[]> {
    assertOffice(caller);
    return freightItemRepository.list();
  },

  async create(input: FreightItemWrite, caller: Caller): Promise<FreightItem> {
    assertWriter(caller);
    await assertUniqueName(input.name, null);
    await assertTradingBrand(input.brandId);
    const item = await freightItemRepository.create(input);
    log.info(
      { freightItemId: item.id, name: item.name, pricing: item.pricing, brandId: item.brandId },
      'freight item added',
    );
    return item;
  },

  async update(id: string, input: FreightItemWrite, caller: Caller): Promise<FreightItem> {
    assertWriter(caller);
    const item = await getOrThrow(id);
    await assertUniqueName(input.name, id);
    await assertTradingBrand(input.brandId);

    if (item.role !== null && input.pricing !== 'plasterboard-rate') {
      throw AppError.validation(`${item.name} is always priced at the plasterboard rate`, [
        {
          path: 'pricing',
          message:
            'The portal books this item from the m² and bags a customer enters, so it cannot have a set price',
        },
      ]);
    }

    await freightItemRepository.update(id, input);
    log.info(
      { freightItemId: id, name: input.name, pricing: input.pricing, brandId: input.brandId },
      'freight item changed',
    );
    return getOrThrow(id);
  },

  /** Switched off — no longer offered for new jobs. Jobs that have it keep it. */
  async archive(id: string, caller: Caller): Promise<FreightItem> {
    assertWriter(caller);
    const item = await getOrThrow(id);
    if (item.role !== null) {
      throw AppError.conflict(
        `${item.name} cannot be switched off — the portal and emailed call-ups book it`,
      );
    }
    await freightItemRepository.setArchived(id, true);
    log.info({ freightItemId: id }, 'freight item switched off');
    return getOrThrow(id);
  },

  async restore(id: string, caller: Caller): Promise<FreightItem> {
    assertWriter(caller);
    const item = await getOrThrow(id);
    // Its brand may have been archived while it was off (6 Nov) — never offer it under that.
    const brand = await brandRepository.findLetterhead(item.brandId);
    if (!brand?.active) {
      throw AppError.conflict(
        `${item.name} is on ${brand?.name ?? 'a brand'} that has been archived — edit it and choose a trading brand first`,
      );
    }
    await freightItemRepository.setArchived(id, false);
    log.info({ freightItemId: id }, 'freight item switched back on');
    return getOrThrow(id);
  },

  /**
   * The item a NEW booking names — it must exist and be switched on.
   *
   * ⚠️ Only for new work. Re-pricing a job that already has a switched-off
   * item must still work, so the pricing reads the item without this check.
   */
  async requireBookable(id: string): Promise<FreightItem> {
    const item = await freightItemRepository.findById(id);
    if (!item) {
      throw AppError.validation('That freight item could not be found', [
        { path: 'freightItemId', message: 'Choose a freight item from the list' },
      ]);
    }
    if (item.archived) {
      throw AppError.validation(`${item.name} is switched off`, [
        { path: 'freightItemId', message: `${item.name} is no longer offered — choose another` },
      ]);
    }
    return item;
  },

  /**
   * The item the system books for a role. Created by the boot migration, so
   * its absence is a broken install rather than a user mistake.
   */
  async forRole(role: FreightItemRole): Promise<FreightItem> {
    const item = await freightItemRepository.findByRole(role);
    if (!item) throw new Error(`no ${role} freight item — the freight item migration has not run`);
    return item;
  },
};

/* ── Guards ─────────────────────────────────────────────────────────────── */

function assertOffice(caller: Caller): void {
  if (!caller.roles.some((role) => OFFICE.has(role))) {
    throw AppError.forbidden('Freight items are for the office');
  }
}

function assertWriter(caller: Caller): void {
  if (!caller.roles.some((role) => WRITERS.has(role))) {
    throw AppError.forbidden('Only a Super Admin or Operations can change freight items');
  }
}

async function assertUniqueName(name: string, selfId: string | null): Promise<void> {
  const owner = await freightItemRepository.findIdByName(name);
  if (owner !== null && owner !== selfId) {
    throw AppError.validation('There is already a freight item with that name', [
      { path: 'name', message: 'Choose a different name' },
    ]);
  }
}

/**
 * The brand an item invoices under must exist and still trade (6 Nov). An
 * archived brand is never offered: a new job would print a retired letterhead.
 */
async function assertTradingBrand(brandId: string): Promise<void> {
  const brand = await brandRepository.findLetterhead(brandId);
  if (!brand?.active) {
    throw AppError.validation('Choose a brand that is still trading', [
      { path: 'brandId', message: 'Choose one of the brands under Settings → Brands' },
    ]);
  }
}

async function getOrThrow(id: string): Promise<FreightItem> {
  const item = await freightItemRepository.findById(id);
  if (!item) throw AppError.notFound('No such freight item');
  return item;
}
