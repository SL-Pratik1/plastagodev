import type { Brand, BrandWrite, LogoUploadRequest, PresignedUpload, Role } from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { buildKey, getStorage } from '../../integrations/storage.js';
import { brandRepository } from './brand.repository.js';

const log = logger.child({ module: 'brands' });

/**
 * Brands (Matt, 2 Nov) — add and edit the company a document is issued as.
 *
 * ── Who may do what ─────────────────────────────────────────────────────────
 * Every staff member READS brands: the pickers on a new customer, a new staff
 * member and an invoice template list them, and the office sees whose
 * letterhead an invoice went out on. Only a SUPER-ADMIN writes them — the bank
 * account an invoice tells a customer to pay into is not day-to-day office
 * work. The route says so and this says it again (§6A double gate).
 */

export interface Caller {
  roles: readonly Role[];
  userId?: string;
}

const CUSTOMER_ROLES = new Set<Role>(['customer-administrator', 'customer-site-supervisor']);

/** The two image slots a brand owns. Each names its own storage segment. */
type ImageSlot = 'logo' | 'gbca-badge';

const IMAGE_LABELS: Record<ImageSlot, string> = {
  logo: 'logo',
  'gbca-badge': 'GBCA badge',
};

export const brandService = {
  async list(caller: Caller): Promise<Brand[]> {
    assertStaff(caller);
    return brandRepository.list();
  },

  async create(input: BrandWrite, caller: Caller): Promise<Brand> {
    assertAdmin(caller);
    await assertUnique(input, null);

    /*
     * A new brand has no badge image yet, so it cannot start with the badge on
     * — the same rule `update` enforces, met here without a lookup.
     */
    if (input.showGbcaBadge) throw badgeWithoutImage();

    const id = await brandRepository.create(input, caller.userId ?? null);
    log.info({ brandId: id, name: input.name }, 'brand created');
    return getOrThrow(id);
  },

  async update(id: string, input: BrandWrite, caller: Caller): Promise<Brand> {
    assertAdmin(caller);
    const existing = await letterheadOrThrow(id);
    await assertUnique(input, id);

    /*
     * ⚠️ The badge prints an IMAGE. Ticked with none uploaded, every invoice
     * and certificate would claim a GBCA membership while showing nothing.
     */
    if (input.showGbcaBadge && existing.gbcaBadgeKey === '') throw badgeWithoutImage();

    /*
     * Editing a brand changes the NEXT document only. Sent invoices are stored
     * PDFs, and issued certificates are frozen — which is what makes it safe
     * to let an administrator change a bank account here at all.
     */
    await brandRepository.update(id, input, caller.userId ?? null);
    log.info({ brandId: id }, 'brand updated');
    return getOrThrow(id);
  },

  /**
   * Stop offering a brand on new customers.
   *
   * Refused while any active customer still trades on it — their next invoice
   * would go out on a letterhead the office has retired — and for the last
   * active brand, because nothing can be booked without one.
   */
  async archive(id: string, caller: Caller): Promise<Brand> {
    assertAdmin(caller);
    const existing = await letterheadOrThrow(id);
    if (!existing.active) return getOrThrow(id);

    const customers = await brandRepository.countActiveAccounts(id);
    if (customers > 0) {
      throw AppError.conflict(
        `${String(customers)} active customer${customers === 1 ? ' is' : 's are'} still on ${existing.name}. Move ${customers === 1 ? 'it' : 'them'} to another brand first.`,
      );
    }

    // Matt, 6 Nov: the freight item decides the brand. A switched-on item on this
    // brand would put a retired letterhead on its next invoice.
    const items = await brandRepository.countActiveFreightItems(id);
    if (items > 0) {
      throw AppError.conflict(
        `${String(items)} freight item${items === 1 ? ' is' : 's are'} still invoiced under ${existing.name}. Move ${items === 1 ? 'it' : 'them'} to another brand under Settings → Pricing → Freight items first.`,
      );
    }

    if ((await brandRepository.countActive()) <= 1) {
      throw AppError.conflict(
        'This is the only active brand. Add another one before archiving it.',
      );
    }

    await brandRepository.setActive(id, false, caller.userId ?? null);
    log.info({ brandId: id }, 'brand archived');
    return getOrThrow(id);
  },

  async restore(id: string, caller: Caller): Promise<Brand> {
    assertAdmin(caller);
    await letterheadOrThrow(id);
    await brandRepository.setActive(id, true, caller.userId ?? null);
    log.info({ brandId: id }, 'brand restored');
    return getOrThrow(id);
  },

  /* ── The two images ─────────────────────────────────────────────────────── */

  /**
   * Somewhere to PUT the image bytes.
   *
   * ⚠️ Nothing is stored yet. Writing the key here would leave every document
   * pointing at an object that may never arrive if the browser gives up
   * halfway; the brand only changes on `confirmImage`, after the bytes landed.
   */
  async presignImage(
    id: string,
    slot: ImageSlot,
    input: LogoUploadRequest,
    caller: Caller,
  ): Promise<PresignedUpload> {
    assertAdmin(caller);
    await letterheadOrThrow(id);

    const key = buildKey({
      scope: 'brands',
      ownerId: id,
      kind: slot,
      contentType: input.contentType,
    });
    return getStorage().presignUpload({
      key,
      contentType: input.contentType,
      contentLength: input.contentLength,
    });
  },

  /**
   * Confirm the bytes landed, and point the brand at them.
   *
   * ⚠️ The key came back from a client, so the path is checked against THIS
   * brand and THIS slot. Without it, a confirm could point one brand's logo at
   * another brand's badge, or at a template-preview PDF — which fails to embed,
   * so the documents would silently lose their mark.
   */
  async confirmImage(id: string, slot: ImageSlot, key: string, caller: Caller): Promise<Brand> {
    assertAdmin(caller);
    const existing = await letterheadOrThrow(id);

    if (!imageKeyPattern(id, slot).test(key)) {
      throw AppError.validation(`That is not this brand's ${IMAGE_LABELS[slot]}`, [
        { path: 'key', message: 'Upload the image again' },
      ]);
    }

    try {
      await getStorage().get(key);
    } catch {
      throw AppError.validation(`The ${IMAGE_LABELS[slot]} did not finish uploading`, [
        { path: 'key', message: 'Try the upload again' },
      ]);
    }

    const previous = slot === 'logo' ? existing.logoKey : existing.gbcaBadgeKey;
    if (slot === 'logo') await brandRepository.setLogoKey(id, key);
    else await brandRepository.setGbcaBadgeKey(id, key);

    // The old object goes only AFTER the new one is stored — never a moment with neither.
    if (previous !== '' && previous !== key) await removeQuietly(previous);

    log.info({ brandId: id, slot, key }, 'brand image updated');
    return getOrThrow(id);
  },

  /** Take an image off. The logo falls back to the company name; the badge switches off. */
  async removeImage(id: string, slot: ImageSlot, caller: Caller): Promise<Brand> {
    assertAdmin(caller);
    const existing = await letterheadOrThrow(id);

    const previous = slot === 'logo' ? existing.logoKey : existing.gbcaBadgeKey;
    if (previous !== '') {
      if (slot === 'logo') await brandRepository.setLogoKey(id, '');
      else await brandRepository.setGbcaBadgeKey(id, '');
      await removeQuietly(previous);
      log.info({ brandId: id, slot }, 'brand image removed');
    }

    return getOrThrow(id);
  },
};

/* ── Guards ─────────────────────────────────────────────────────────────── */

function assertStaff(caller: Caller): void {
  if (caller.roles.length === 0 || caller.roles.every((role) => CUSTOMER_ROLES.has(role))) {
    throw AppError.forbidden('Brands are for the office');
  }
}

function assertAdmin(caller: Caller): void {
  assertStaff(caller);
  if (!caller.roles.includes('super-admin')) {
    throw AppError.forbidden('Only a super admin can change brands');
  }
}

/** Name and prefix are each unique across brands — checked here for a clear message, and by index for a race. */
async function assertUnique(input: BrandWrite, selfId: string | null): Promise<void> {
  const [nameOwner, prefixOwner] = await Promise.all([
    brandRepository.findIdByName(input.name),
    brandRepository.findIdByPrefix(input.invoicePrefix),
  ]);

  if (nameOwner !== null && nameOwner !== selfId) {
    throw AppError.validation('There is already a brand with that name', [
      { path: 'name', message: 'Choose a different name' },
    ]);
  }
  if (prefixOwner !== null && prefixOwner !== selfId) {
    throw AppError.validation('Another brand already uses that invoice prefix', [
      { path: 'invoicePrefix', message: 'Each brand needs its own prefix' },
    ]);
  }
}

function badgeWithoutImage(): AppError {
  return AppError.validation('Upload the GBCA badge image before turning the badge on', [
    { path: 'showGbcaBadge', message: 'Upload this year’s badge first' },
  ]);
}

async function letterheadOrThrow(id: string) {
  const brand = await brandRepository.findLetterhead(id);
  if (!brand) throw AppError.notFound('That brand does not exist');
  return brand;
}

async function getOrThrow(id: string): Promise<Brand> {
  const brand = await brandRepository.get(id);
  if (!brand) throw AppError.notFound('That brand does not exist');
  return brand;
}

/** `[prefix/]brands/<this id>/<this slot>/<uuid>.<ext>` — anchored on both sides. */
function imageKeyPattern(id: string, slot: ImageSlot): RegExp {
  return new RegExp(`(?:^|/)brands/${id}/${slot}/[^/]+$`);
}

/** Storage clean-up never fails the request: an orphaned image costs bytes, not correctness. */
async function removeQuietly(key: string): Promise<void> {
  try {
    await getStorage().remove(key);
  } catch (error) {
    log.warn({ err: error, key }, 'could not remove the old brand image');
  }
}
