import type { FreightItem, FreightItemRole, FreightItemWrite } from '@plastago/shared';
import { BRAND } from './fake-brands.js';

/**
 * Freight items for the tests (Matt, 2 Nov) — the five the boot migration
 * makes, at fixed ids, so a test can say "a hook bin" without a database.
 */
export const FREIGHT = {
  bagged: '0000000000000000000000f1',
  handLoad: '0000000000000000000000f2',
  hookBin5: '0000000000000000000000f3',
  hookBin10: '0000000000000000000000f4',
  hookBin15: '0000000000000000000000f5',
} as const;

/** No Xero codes yet. */
const NO_CODES = { xeroAccountCode: null, xeroItemCode: null, xeroWeightItemCode: null } as const;

export const SEED_FREIGHT_ITEMS: readonly FreightItem[] = [
  { id: FREIGHT.bagged, name: 'Plasterboard — bagged', pricing: 'plasterboard-rate', role: 'bagged', brandId: BRAND.plastago, archived: false, ...NO_CODES },
  { id: FREIGHT.handLoad, name: 'Plasterboard — hand load', pricing: 'plasterboard-rate', role: 'hand-load', brandId: BRAND.plastago, archived: false, ...NO_CODES },
  { id: FREIGHT.hookBin5, name: 'Hook bin 5 m³', pricing: 'set-price', role: null, brandId: BRAND.plastago, archived: false, ...NO_CODES },
  { id: FREIGHT.hookBin10, name: 'Hook bin 10 m³', pricing: 'set-price', role: null, brandId: BRAND.plastago, archived: false, ...NO_CODES },
  { id: FREIGHT.hookBin15, name: 'Hook bin 15 m³', pricing: 'set-price', role: null, brandId: BRAND.plastago, archived: false, ...NO_CODES },
];

let counter = 0;

/** An in-memory stand-in for `freightItemRepository`, seeded with the five. */
export function createFakeFreightItemRepository() {
  const items = new Map(SEED_FREIGHT_ITEMS.map((item) => [item.id, { ...item }]));

  const repository = {
    async list(): Promise<FreightItem[]> {
      return Promise.resolve([...items.values()].map((item) => ({ ...item })));
    },
    async findById(id: string): Promise<FreightItem | null> {
      const item = items.get(id);
      return Promise.resolve(item ? { ...item } : null);
    },
    async findByRole(role: FreightItemRole): Promise<FreightItem | null> {
      const item = [...items.values()].find((candidate) => candidate.role === role);
      return Promise.resolve(item ? { ...item } : null);
    },
    async findIdByName(name: string): Promise<string | null> {
      const wanted = name.trim().toLowerCase();
      const item = [...items.values()].find((candidate) => candidate.name.toLowerCase() === wanted);
      return Promise.resolve(item?.id ?? null);
    },
    async namesByIds(ids: readonly string[]): Promise<Map<string, string>> {
      return Promise.resolve(
        new Map(ids.flatMap((id) => (items.has(id) ? [[id, items.get(id)!.name] as const] : []))),
      );
    },
    async create(input: FreightItemWrite): Promise<FreightItem> {
      counter += 1;
      const item: FreightItem = {
        id: `00000000000000000000a${counter.toString(16).padStart(3, '0')}`,
        name: input.name,
        pricing: input.pricing,
        role: null,
        brandId: input.brandId,
        archived: false,
        xeroAccountCode: input.xeroAccountCode ?? null,
        xeroItemCode: input.xeroItemCode ?? null,
        xeroWeightItemCode: input.pricing === 'set-price' ? null : (input.xeroWeightItemCode ?? null),
      };
      items.set(item.id, item);
      return Promise.resolve({ ...item });
    },
    async update(id: string, input: FreightItemWrite): Promise<void> {
      const item = items.get(id);
      if (item) {
        items.set(id, { ...item, name: input.name, pricing: input.pricing, brandId: input.brandId });
      }
      return Promise.resolve();
    },
    async setArchived(id: string, archived: boolean): Promise<void> {
      const item = items.get(id);
      if (item) items.set(id, { ...item, archived });
      return Promise.resolve();
    },
  };

  return { repository, items };
}
