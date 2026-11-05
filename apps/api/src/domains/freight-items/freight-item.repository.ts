import type {
  FreightItem,
  FreightItemPricing,
  FreightItemRole,
  FreightItemWrite,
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
  archived: boolean;
}

function toFreightItem(row: RawFreightItem): FreightItem {
  return {
    id: row._id.toHexString(),
    name: row.name,
    pricing: row.pricing,
    role: row.role ?? null,
    archived: row.archived,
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
    const valid = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
    if (valid.length === 0) return new Map();
    const rows = await FreightItemModel.find({
      _id: { $in: valid.map((id) => new Types.ObjectId(id)) },
    })
      .select({ name: 1 })
      .lean<Array<{ _id: Types.ObjectId; name: string }>>();
    return new Map(rows.map((row) => [row._id.toHexString(), row.name]));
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
      archived: false,
      displayOrder: (last?.displayOrder ?? -1) + 1,
    });
    return toFreightItem(created.toObject<RawFreightItem>());
  },

  async update(id: string, input: FreightItemWrite): Promise<void> {
    await FreightItemModel.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { name: input.name, pricing: input.pricing } },
    );
  },

  async setArchived(id: string, archived: boolean): Promise<void> {
    await FreightItemModel.updateOne({ _id: new Types.ObjectId(id) }, { $set: { archived } });
  },
};
