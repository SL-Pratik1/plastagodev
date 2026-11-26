import {
  type FreightItem,
  type FreightItemPricing,
  type FreightItemRole,
  type FreightItemWrite,
} from '@plastago/shared';
import { Types } from 'mongoose';
import { FreightItemModel } from './freight-item.model.js';

/** Case-insensitive, matching the unique index — "hook bin 20 m³" is "Hook Bin 20 M³". */
const BY_NAME = { locale: 'en', strength: 2 } as const;

interface RawFreightItem {
  _id: Types.ObjectId;
  name: string;
  pricing: FreightItemPricing;
  role?: FreightItemRole | null;
  brandId: Types.ObjectId;
  archived: boolean;
  xeroAccountCode?: string | null;
  xeroItemCode?: string | null;
  xeroWeightItemCode?: string | null;
}

/** A blank code is no code. */
function code(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

function toFreightItem(row: RawFreightItem): FreightItem {
  return {
    id: row._id.toHexString(),
    name: row.name,
    pricing: row.pricing,
    role: row.role ?? null,
    brandId: String(row.brandId),
    archived: row.archived,
    xeroAccountCode: row.xeroAccountCode ?? null,
    xeroItemCode: row.xeroItemCode ?? null,
    // Only Multi Rate has a separate weight charge to code.
    xeroWeightItemCode: row.pricing === 'set-price' ? null : (row.xeroWeightItemCode ?? null),
  };
}

export const freightItemRepository = {
  /** Every item, switched-off ones included, in the order they were added. */
  async list(): Promise<FreightItem[]> {
    const rows = await FreightItemModel.find()
      .sort({ displayOrder: 1, _id: 1 })
      .lean<RawFreightItem[]>();
    return rows.map(toFreightItem);
  },

  async findById(id: string): Promise<FreightItem | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const row = await FreightItemModel.findById(new Types.ObjectId(id)).lean<RawFreightItem>();
    return row ? toFreightItem(row) : null;
  },

  /** The item the system books for this role — the portal's bagged or hand load. */
  async findByRole(role: FreightItemRole): Promise<FreightItem | null> {
    const row = await FreightItemModel.findOne({ role }).lean<RawFreightItem>();
    return row ? toFreightItem(row) : null;
  },

  async findIdByName(name: string): Promise<string | null> {
    const row = await FreightItemModel.findOne({ name: name.trim() })
      .collation(BY_NAME)
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }>();
    return row ? row._id.toHexString() : null;
  },

  /** Names for a set of ids, for showing jobs. One read however many jobs. */
  async namesByIds(ids: readonly string[]): Promise<Map<string, string>> {
    const labels = await this.labelsByIds(ids);
    return new Map([...labels].map(([id, label]) => [id, label.name]));
  },

  /**
   * Name and whether it is counted (a set-price item) for a set of ids — what a
   * list of jobs shows: "2 × Hook bin 10 m³" or the m² (6 Nov). One read.
   */
  async labelsByIds(
    ids: readonly string[],
  ): Promise<Map<string, { name: string; setPrice: boolean }>> {
    const valid = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
    if (valid.length === 0) return new Map();
    const rows = await FreightItemModel.find({
      _id: { $in: valid.map((id) => new Types.ObjectId(id)) },
    })
      .select({ name: 1, pricing: 1 })
      .lean<Array<{ _id: Types.ObjectId; name: string; pricing: string }>>();
    return new Map(
      rows.map((row) => [
        row._id.toHexString(),
        { name: row.name, setPrice: row.pricing === 'set-price' },
      ]),
    );
  },

  async create(input: FreightItemWrite): Promise<FreightItem> {
    const last = await FreightItemModel.findOne()
      .sort({ displayOrder: -1 })
      .select({ displayOrder: 1 })
      .lean<{ displayOrder: number }>();
    const created = await FreightItemModel.create({
      name: input.name,
      pricing: input.pricing,
      role: null,
      brandId: new Types.ObjectId(input.brandId),
      archived: false,
      displayOrder: (last?.displayOrder ?? -1) + 1,
      xeroAccountCode: code(input.xeroAccountCode),
      xeroItemCode: code(input.xeroItemCode),
      xeroWeightItemCode: input.pricing === 'set-price' ? null : code(input.xeroWeightItemCode),
    });
    return toFreightItem(created.toObject<RawFreightItem>());
  },

  async update(id: string, input: FreightItemWrite): Promise<void> {
    await FreightItemModel.updateOne(
      { _id: new Types.ObjectId(id) },
      {
        $set: {
          name: input.name,
          pricing: input.pricing,
          brandId: new Types.ObjectId(input.brandId),
          // Left out of the request: unchanged.
          ...(input.xeroAccountCode !== undefined
            ? { xeroAccountCode: code(input.xeroAccountCode) }
            : {}),
          ...(input.xeroItemCode !== undefined ? { xeroItemCode: code(input.xeroItemCode) } : {}),
          ...(input.pricing === 'set-price'
            ? { xeroWeightItemCode: null }
            : input.xeroWeightItemCode !== undefined
              ? { xeroWeightItemCode: code(input.xeroWeightItemCode) }
              : {}),
        },
      },
    );
  },

  async setArchived(id: string, archived: boolean): Promise<void> {
    await FreightItemModel.updateOne({ _id: new Types.ObjectId(id) }, { $set: { archived } });
  },
};
