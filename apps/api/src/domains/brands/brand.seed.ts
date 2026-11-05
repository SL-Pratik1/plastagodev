import { BrandModel } from './brand.model.js';

/**
 * Brands for scripts — the seeds and the TransVirtual import.
 *
 * ⚠️ Never used by the running API. Brands are records the office creates in
 * Settings; these helpers only exist so a script that says "the PlastaGo
 * brand" can get its id without hard-coding one, because a brand's `_id` is a
 * Mongo id minted on insert and differs in every database.
 */

const NAME_COLLATION = { locale: 'en', strength: 2 } as const;

/**
 * The id of the brand with this name, creating it if there is none.
 *
 * Found by name, case-insensitively — the same rule the unique index applies —
 * so running a seed twice reuses the brand rather than failing on the index.
 * `$setOnInsert` only: a re-run never renames, re-activates or re-letters a
 * brand the office has since edited.
 */
export function ensureBrand(name: string, options: { active?: boolean } = {}): Promise<string> {
  // Remembered per run: an import script asks once per record, and must not query once per record.
  const key = name.toLowerCase();
  let pending = resolved.get(key);
  if (!pending) {
    pending = findOrCreate(name, options.active ?? true);
    resolved.set(key, pending);
    // A failed lookup is not remembered, so the next record tries again.
    pending.catch(() => resolved.delete(key));
  }
  return pending;
}

const resolved = new Map<string, Promise<string>>();

async function findOrCreate(name: string, active: boolean): Promise<string> {
  const existing = await BrandModel.findOne({ name })
    .collation(NAME_COLLATION)
    .select({ _id: 1 })
    .lean<{ _id: { toHexString(): string } }>();
  if (existing) return existing._id.toHexString();

  const created = await BrandModel.create({ name, active });
  return created._id.toHexString();
}

/** The keys the seed data is written in. Local to the scripts — never stored. */
export type SeedBrandKey = 'plastago' | 'easylift' | 'brickgo';

/**
 * The three brands the demo data is written against, as ids.
 *
 * BrickGo is created archived: registered, not yet trading — which is also what
 * keeps it out of the pickers on a demo database.
 */
export async function seedBrandIds(): Promise<Record<SeedBrandKey, string>> {
  const [plastago, easylift, brickgo] = await Promise.all([
    ensureBrand('PlastaGo'),
    ensureBrand('EasyLift'),
    ensureBrand('BrickGo', { active: false }),
  ]);
  return { plastago, easylift, brickgo };
}
