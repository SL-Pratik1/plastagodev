import type { Brand, BrandWrite } from '@plastago/shared';
import { Types } from 'mongoose';
import { getStorage } from '../../integrations/storage.js';
import { AccountModel } from '../accounts/account.model.js';
import { FreightItemModel } from '../freight-items/freight-item.model.js';
import { BrandModel } from './brand.model.js';

/**
 * Repository layer — the only file in this domain that touches Mongoose
 * (§6A.3 #5). Ids cross this boundary as hex strings, never as ObjectIds.
 */

/** Case-insensitive, matching the collation on the two unique indexes. */
const NAME_COLLATION = { locale: 'en', strength: 2 } as const;

/**
 * A brand as the DOCUMENTS need it — the storage keys rather than links.
 *
 * The invoice and certificate renderers read the image bytes through storage,
 * so they want the key; the settings screen wants a link it can show. Keeping
 * the two shapes apart is what stops a short-lived URL ever being stored.
 */
export interface BrandLetterhead {
  id: string;
  name: string;
  companyName: string;
  abn: string;
  address: string;
  phone: string;
  email: string;
  colour: string;
  invoicePrefix: string;
  paymentTermsDays: number;
  paymentTermsText: string;
  footerText: string;
  bankAccountName: string;
  bankBsb: string;
  bankAccount: string;
  logoKey: string;
  gbcaBadgeKey: string;
  showGbcaBadge: boolean;
  certificateOutcomeText: string;
  active: boolean;
}

interface RawBrand {
  _id: Types.ObjectId;
  name: string;
  companyName?: string;
  abn?: string;
  address?: string;
  phone?: string;
  email?: string;
  colour?: string;
  invoicePrefix?: string;
  paymentTermsDays?: number;
  paymentTermsText?: string;
  footerText?: string;
  bankAccountName?: string;
  bankBsb?: string;
  bankAccount?: string;
  logoKey?: string;
  gbcaBadgeKey?: string;
  showGbcaBadge?: boolean;
  certificateOutcomeText?: string;
  active: boolean;
}

/**
 * ⚠️ Every optional field is coalesced: `.lean()` does not apply schema
 * defaults, so a row written before a field existed comes back without it.
 */
function toLetterhead(raw: RawBrand): BrandLetterhead {
  return {
    id: raw._id.toHexString(),
    name: raw.name,
    companyName: raw.companyName ?? '',
    abn: raw.abn ?? '',
    address: raw.address ?? '',
    phone: raw.phone ?? '',
    email: raw.email ?? '',
    colour: raw.colour ?? '#1a4d3a',
    invoicePrefix: raw.invoicePrefix ?? '',
    paymentTermsDays: raw.paymentTermsDays ?? 7,
    paymentTermsText: raw.paymentTermsText ?? '',
    footerText: raw.footerText ?? '',
    bankAccountName: raw.bankAccountName ?? '',
    bankBsb: raw.bankBsb ?? '',
    bankAccount: raw.bankAccount ?? '',
    logoKey: raw.logoKey ?? '',
    gbcaBadgeKey: raw.gbcaBadgeKey ?? '',
    showGbcaBadge: raw.showGbcaBadge ?? false,
    certificateOutcomeText: raw.certificateOutcomeText ?? '',
    active: raw.active,
  };
}

/**
 * A short-lived link to a stored image, or null.
 *
 * Never throws: an image that cannot be read is a gap on the screen, and
 * failing the brand list over a thumbnail would take every picker down with it.
 */
async function imageUrlFor(key: string): Promise<string | null> {
  if (key.trim() === '') return null;
  try {
    return await getStorage().presignDownload(key);
  } catch {
    return null;
  }
}

/** The screen's shape: links instead of keys, plus the customer and item counts. */
async function toBrand(
  raw: RawBrand,
  accountCount: number,
  freightItemCount: number,
): Promise<Brand> {
  const { logoKey, gbcaBadgeKey, ...letterhead } = toLetterhead(raw);
  const [logoUrl, gbcaBadgeUrl] = await Promise.all([
    imageUrlFor(logoKey),
    imageUrlFor(gbcaBadgeKey),
  ]);
  return { ...letterhead, logoUrl, gbcaBadgeUrl, accountCount, freightItemCount };
}

function toObjectId(id: string): Types.ObjectId | null {
  return Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;
}

export const brandRepository = {
  /**
   * Every brand — trading first, then in the order they were added — with its
   * customer count. Added-order, not alphabetical, because the FIRST trading
   * brand is what a new customer, template or staff member starts on: the
   * business's own brand, not whichever sorts first (QA, 2 Nov).
   *
   * The count is one grouped read over `accounts` (indexed on brand), not a
   * count per brand — a handful of brands either way, but the screen should
   * not cost a round trip per row.
   */
  async list(): Promise<Brand[]> {
    const [rows, counts, items] = await Promise.all([
      BrandModel.find().sort({ active: -1, createdAt: 1, _id: 1 }).lean<RawBrand[]>(),
      AccountModel.aggregate<{ _id: Types.ObjectId; count: number }>([
        { $group: { _id: '$brandId', count: { $sum: 1 } } },
      ]),
      // Switched-on freight items per brand (6 Nov) — the same one grouped read.
      FreightItemModel.aggregate<{ _id: Types.ObjectId; count: number }>([
        { $match: { archived: false } },
        { $group: { _id: '$brandId', count: { $sum: 1 } } },
      ]),
    ]);

    const countOf = new Map(counts.map((row) => [String(row._id), row.count]));
    const itemsOf = new Map(items.map((row) => [String(row._id), row.count]));

    return Promise.all(
      rows.map((raw) =>
        toBrand(
          raw,
          countOf.get(raw._id.toHexString()) ?? 0,
          itemsOf.get(raw._id.toHexString()) ?? 0,
        ),
      ),
    );
  },

  async get(id: string): Promise<Brand | null> {
    const objectId = toObjectId(id);
    if (!objectId) return null;
    const [raw, count, items] = await Promise.all([
      BrandModel.findById(objectId).lean<RawBrand>(),
      AccountModel.countDocuments({ brandId: objectId }),
      FreightItemModel.countDocuments({ brandId: objectId, archived: false }),
    ]);
    return raw ? toBrand(raw, count, items) : null;
  },

  async findLetterhead(id: string): Promise<BrandLetterhead | null> {
    const objectId = toObjectId(id);
    if (!objectId) return null;
    const raw = await BrandModel.findById(objectId).lean<RawBrand>();
    return raw ? toLetterhead(raw) : null;
  },

  /** Several at once, for a batch of documents that may span brands. */
  async findLetterheads(ids: readonly string[]): Promise<Map<string, BrandLetterhead>> {
    const objectIds = [...new Set(ids)]
      .map(toObjectId)
      .filter((id): id is Types.ObjectId => id !== null);
    if (objectIds.length === 0) return new Map();

    const rows = await BrandModel.find({ _id: { $in: objectIds } }).lean<RawBrand[]>();
    return new Map(rows.map((raw) => [raw._id.toHexString(), toLetterhead(raw)]));
  },

  /** The id of another brand already using this name, if any. */
  async findIdByName(name: string): Promise<string | null> {
    const row = await BrandModel.findOne({ name })
      .collation(NAME_COLLATION)
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }>();
    return row ? row._id.toHexString() : null;
  },

  /** The id of another brand already printing this prefix, if any. Blank never clashes. */
  async findIdByPrefix(prefix: string): Promise<string | null> {
    if (prefix === '') return null;
    const row = await BrandModel.findOne({ invoicePrefix: prefix })
      .collation(NAME_COLLATION)
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }>();
    return row ? row._id.toHexString() : null;
  },

  async create(input: BrandWrite, userId: string | null): Promise<string> {
    const created = await BrandModel.create({
      ...input,
      active: true,
      updatedById: userId ? toObjectId(userId) : null,
    });
    return created._id.toHexString();
  },

  /**
   * ⚠️ The image keys are deliberately not in this write. They are set by the
   * upload-confirm endpoints only, after the bytes have landed, so a stale form
   * can never repoint or blank a logo.
   */
  async update(id: string, input: BrandWrite, userId: string | null): Promise<void> {
    await BrandModel.updateOne(
      { _id: toObjectId(id) },
      { $set: { ...input, updatedById: userId ? toObjectId(userId) : null } },
    );
  },

  async setActive(id: string, active: boolean, userId: string | null): Promise<void> {
    await BrandModel.updateOne(
      { _id: toObjectId(id) },
      { $set: { active, updatedById: userId ? toObjectId(userId) : null } },
    );
  },

  async setLogoKey(id: string, key: string): Promise<void> {
    await BrandModel.updateOne({ _id: toObjectId(id) }, { $set: { logoKey: key } });
  },

  /**
   * Clearing the badge image also switches the badge off — a tick with no
   * image would claim a badge the documents cannot print.
   */
  async setGbcaBadgeKey(id: string, key: string): Promise<void> {
    await BrandModel.updateOne(
      { _id: toObjectId(id) },
      { $set: key === '' ? { gbcaBadgeKey: '', showGbcaBadge: false } : { gbcaBadgeKey: key } },
    );
  },

  /** Customers still trading on this brand. Archiving waits until there are none. */
  async countActiveAccounts(id: string): Promise<number> {
    return AccountModel.countDocuments({ brandId: toObjectId(id), status: 'active' });
  },

  /** Switched-on freight items invoiced under this brand (6 Nov). */
  async countActiveFreightItems(id: string): Promise<number> {
    return FreightItemModel.countDocuments({ brandId: toObjectId(id), archived: false });
  },

  async countActive(): Promise<number> {
    return BrandModel.countDocuments({ active: true });
  },

  /** Every active brand's id — what the first super-admin is given. */
  async activeIds(): Promise<string[]> {
    const rows = await BrandModel.find({ active: true })
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>();
    return rows.map((row) => row._id.toHexString());
  },
};
