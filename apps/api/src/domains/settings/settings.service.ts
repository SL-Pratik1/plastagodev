import {
  BUILT_IN_CHARGE_LABELS,
  isBuiltInChargeCode,
  RESTORABLE_SYSTEM_CHARGE_CODES as RESTORABLE_CODES,
  systemChargeType,
} from '@plastago/shared';
import type {
  AdditionalServiceActive,
  AdditionalServiceCreate,
  AdditionalServiceSetting,
  AdditionalServiceUpdate,
  DriverListName,
  DriverListOption,
  DriverLists,
  DriverListWrite,
  RateCardCreate,
  RateCardServicePricesWrite,
  RateCardSummary,
  RateCardUpdate,
  RateScheduleCreate,
  Role,
  Settings,
  ZoneCreate,
  ZoneRateInput,
  ZoneOrder,
  ZonePricesResult,
  ZonePricesSet,
  ZoneSummary,
  ZoneUpdate,
  InvoiceTemplate,
  InvoiceTemplateWrite,
  InvoicingSettings,
  InvoiceSendingSetting,
  Invoice,
  LogoUploadRequest,
  PresignedUpload,
  TemplatePreview,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { withTransaction } from '../../lib/transaction.js';
import { settingsRepository } from './settings.repository.js';
import { buildKey, getStorage, SETTINGS_OWNER } from '../../integrations/storage.js';
import { renderInvoicePdf } from '../../integrations/invoice-pdf.js';
import { invoiceRenderService } from '../invoices/invoice-render.service.js';
import { brandRepository } from '../brands/brand.repository.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import { photoLinkService } from '../photo-links/photo-link.service.js';
import { todayInSydney } from '../../lib/business-day.js';

const log = logger.child({ module: 'settings' });

/**
 * Settings (M2.4, M6).
 *
 * ── Why the rules live here and not in the form ───────────────────────────
 * The settings screen is the one place where a single wrong field changes how
 * every job afterwards behaves — a bank BSB with no account number prints an
 * invoice that gets paid into nothing, and a back-dated rate schedule reprices
 * work that has already been billed. The form validates for the person typing;
 * this validates for everyone downstream, and it is the only one of the two
 * that a script or a stale tab cannot skip.
 */

export interface Caller {
  roles: readonly Role[];
  accountId: string | null;
  /** Who is saving, where a write records it. */
  userId?: string;
  name?: string;
}

/**
 * Only two roles may write settings.
 *
 * Office staff read them constantly — the SLA and the rate card are on screen
 * while they book — so reading is open to signed-in staff. Writing is not:
 * these are platform-wide, and the blast radius of a mistake is every job.
 *
 * ⚠️ Invoicing is the only writable section left. Notification rules,
 * integration checks and the credential-type register were all removed: each
 * was a write nothing downstream ever read. See the note in `@plastago/shared`'s
 * settings schema for what replaced them, and what deliberately did not.
 */
const WRITERS = new Set<Role>(['super-admin', 'operations']);

/** Customers never see platform settings at all — their rates reach them via a quote. */
const CUSTOMER_ROLES = new Set<Role>(['customer-administrator', 'customer-site-supervisor']);

export const settingsService = {
  async get(caller: Caller): Promise<Settings> {
    assertStaff(caller);
    return settingsRepository.get();
  },

  /**
   * M7 — invoicing.
   *
   * What is left here is workflow and the certificate signer. The letterhead —
   * company, ABN, bank, logo, prefix, payment terms, footer, GBCA — moved to
   * the brand (2 Nov) and is validated there.
   */
  async saveInvoicing(input: InvoicingSettings, caller: Caller): Promise<Settings['invoicing']> {
    assertWriter(caller);

    await settingsRepository.saveInvoicing(input);
    const saved = await settingsRepository.get();
    return saved.invoicing;
  },

  /**
   * "When a job is completed: Hold invoices for approval / Send automatically"
   * (27 Nov). Super Admin only — whether invoices reach customers with nobody
   * looking at them first is the business's call, not day-to-day office work.
   *
   * Applies to jobs completed from now on. Invoices already waiting are not
   * sent by switching to automatic: each still needs Approve & send.
   */
  async setInvoiceSending(
    input: InvoiceSendingSetting,
    caller: Caller,
  ): Promise<Settings['invoicing']> {
    assertStaff(caller);
    if (!caller.roles.includes('super-admin')) {
      throw AppError.forbidden('Only a Super Admin can change when invoices are sent');
    }

    await settingsRepository.saveInvoiceSending({
      mode: input.mode,
      userId: caller.userId ?? 'unknown',
      name: caller.name ?? 'Unknown',
    });
    log.info({ mode: input.mode, by: caller.name }, 'invoice sending rule changed');

    return (await settingsRepository.get()).invoicing;
  },

  /* ── The certificate signature (M9.5 · F52) ────────────────────────────── */

  /*
   * Two steps, like a brand's logo: the browser PUTs the image to storage
   * first, and only a confirmed upload changes what the certificates print.
   * The key segment it will accept back is fixed here, never a parameter — a
   * guard whose value arrives from the caller is not a guard.
   */

  async presignCertificateSignature(
    input: LogoUploadRequest,
    caller: Caller,
  ): Promise<PresignedUpload> {
    assertWriter(caller);

    const key = buildKey({
      scope: 'settings',
      ownerId: SETTINGS_OWNER,
      kind: 'certificate-signature',
      contentType: input.contentType,
    });

    return getStorage().presignUpload({
      key,
      contentType: input.contentType,
      contentLength: input.contentLength,
    });
  },

  /**
   * Confirm the bytes landed, and point the certificates at them.
   *
   * ⚠️ Read back before it is accepted, exactly as the logo is: a key that
   * 404s means the PUT never completed, and storing it would replace a working
   * signature with a blank space on every certificate from then on.
   */
  async confirmCertificateSignature(key: string, caller: Caller): Promise<string | null> {
    assertWriter(caller);

    if (!SIGNATURE_KEY_SEGMENT.test(key)) {
      throw AppError.validation('That is not a certificate signature', [
        { path: 'key', message: 'Upload the signature again' },
      ]);
    }

    try {
      await getStorage().get(key);
    } catch {
      throw AppError.validation('The signature did not finish uploading', [
        { path: 'key', message: 'Try the upload again' },
      ]);
    }

    const previous = await settingsRepository.certificateSignatureKey();
    await settingsRepository.setCertificateSignatureKey(key);

    // New one stored first — see the note on the logo's ordering.
    if (previous !== '' && previous !== key) await removeQuietly(previous);

    log.info({ key }, 'certificate signature updated');
    return (await settingsRepository.get()).invoicing.certificateSignatureUrl;
  },

  /**
   * Take the signature image off the certificates.
   *
   * The NAME stays. Removing the image leaves the name printed over a rule,
   * which is a signed document; clearing both would leave one that looks
   * unsigned, and that is a separate decision the administrator makes on the
   * form.
   */
  async removeCertificateSignature(caller: Caller): Promise<void> {
    assertWriter(caller);

    const previous = await settingsRepository.certificateSignatureKey();
    if (previous === '') return;

    await settingsRepository.setCertificateSignatureKey('');
    await removeQuietly(previous);

    log.info('certificate signature removed');
  },

  /* ── Invoice templates (M7.5) ──────────────────────────────────────────── */

  async createInvoiceTemplate(
    input: InvoiceTemplateWrite,
    caller: Caller,
  ): Promise<InvoiceTemplate> {
    assertWriter(caller);

    /*
     * The name is no longer the id (5 Nov — Mongo gives the template one), but
     * two templates with one name would still be impossible to tell apart on
     * the customer screen, so the name stays unique.
     */
    if (await settingsRepository.findInvoiceTemplateByName(input.name)) {
      throw AppError.conflict(`A template called "${input.name}" already exists`);
    }

    // A new template only on a brand still trading — the same rule as a new customer.
    const brand = await brandRepository.findLetterhead(input.brandId);
    if (!brand?.active) {
      throw AppError.validation('Choose a brand that is still active', [
        { path: 'brandId', message: 'That brand does not exist or has been archived' },
      ]);
    }

    const id = await settingsRepository.createInvoiceTemplate(input);
    log.info({ templateId: id, layout: input.layout }, 'invoice template created');

    return findTemplateOrThrow(id);
  },

  async updateInvoiceTemplate(
    id: string,
    input: InvoiceTemplateWrite,
    caller: Caller,
  ): Promise<InvoiceTemplate> {
    assertWriter(caller);

    if (!(await settingsRepository.findInvoiceTemplate(id))) {
      throw AppError.notFound(`No invoice template is configured for "${id}"`);
    }

    // An archived brand is still a real one: a template on it may be renamed or recoloured.
    if (!(await brandRepository.findLetterhead(input.brandId))) {
      throw AppError.validation('Choose a brand', [
        { path: 'brandId', message: 'That brand does not exist' },
      ]);
    }

    /*
     * ⚠️ Editing a template does NOT change any invoice already sent.
     *
     * `invoices.templateName` is frozen at render time, and the PDF itself is
     * stored. So renaming or recolouring here affects the NEXT invoice only —
     * which is what makes this safe to expose at all.
     */
    await settingsRepository.updateInvoiceTemplate(id, input);
    log.info({ templateId: id }, 'invoice template updated');

    return findTemplateOrThrow(id);
  },

  /**
   * Retire a template.
   *
   * Refused while any account names it: the account would fall back to its
   * brand default silently, and "why does this builder's invoice suddenly
   * look different?" is a question nobody would connect to a settings change
   * made weeks earlier.
   */
  async deleteInvoiceTemplate(id: string, caller: Caller): Promise<void> {
    assertWriter(caller);

    const existing = await settingsRepository.findInvoiceTemplate(id);
    if (!existing) throw AppError.notFound(`No invoice template is configured for "${id}"`);

    const assigned = await settingsRepository.countAccountsOnTemplate(id);
    if (assigned > 0) {
      throw AppError.conflict(
        `${String(assigned)} account${assigned === 1 ? '' : 's'} still invoice on this template. Move them to another one first.`,
      );
    }

    await settingsRepository.deleteInvoiceTemplate(id);
    log.info({ templateId: id }, 'invoice template deleted');
  },

  /**
   * M7.5 — draw one template with invented figures, so it can be looked at.
   *
   * ── Why this exists ───────────────────────────────────────────────────────
   * ⚠️ Until now a template was chosen blind: an administrator picked a layout
   * and typed a hex colour, and the first rendering anybody ever saw was on a
   * real invoice already on its way to a builder. Getting it wrong was not
   * recoverable — a sent invoice cannot be unsent.
   *
   * ── Why the figures are invented ──────────────────────────────────────────
   * Previewing the most recent real invoice would put one customer's site,
   * job and amounts on screen for whoever happened to be editing a template,
   * which is a disclosure nobody asked for. The sample below is fiction, and
   * the branding around it — company, ABN, bank, logo — is real, because that
   * is the half a person is checking.
   */
  async previewTemplate(id: string, caller: Caller): Promise<TemplatePreview> {
    assertWriter(caller);

    const template = (await settingsRepository.get()).invoicing.templates.find(
      (candidate) => candidate.id === id,
    );
    if (!template) throw AppError.notFound(`No invoice template is configured for "${id}"`);

    // The template's OWN brand — previewing an EasyLift template on PlastaGo's letterhead proves nothing.
    const branding = await invoiceRenderService.brandingFor(template.brandId);
    if (!branding) throw AppError.notFound('The brand this template prints for no longer exists');

    const pdf = await renderInvoicePdf({
      invoice: sampleInvoice(template.name, template.brandId),
      template,
      branding: branding.letterhead,
      invoiceNumberPrefix: branding.invoiceNumberPrefix,
      logo: branding.logo,
      gbcaBadge: branding.gbcaBadge,
      // The right address with no real job behind it — a preview opens no photos.
      photoLink: photoLinkService.sampleUrl(),
      jobContext: SAMPLE_JOB_CONTEXT,
    });

    const key = buildKey({
      scope: 'settings',
      ownerId: SETTINGS_OWNER,
      kind: 'template-preview',
      contentType: 'application/pdf',
    });

    await getStorage().put(key, pdf, 'application/pdf');

    log.info({ templateId: id }, 'template preview rendered');

    return {
      url: await getStorage().presignDownload(key),
      fileName: `Preview — ${template.name}.pdf`,
    };
  },

  /* ── Rate cards (M6.1) ─────────────────────────────────────────────────── */

  /* ── Zones (M6.3) ──────────────────────────────────────────────────────── */

  /**
   * A new service area, priced by copying one that already exists.
   *
   * ── Why the caller nominates a zone to copy ───────────────────────────────
   * A zone with no rates prices nothing on any card, so every job booked into it
   * falls back to `default` — which has no rates for it either — and the booking
   * is refused with a 503 the office cannot act on. Copying per card also keeps
   * each customer's negotiated discount: Clarendon's new-zone row comes from
   * Clarendon's source row, not from one flat number applied to everybody.
   *
   * The slug is derived from the label, so an administrator opening "Central
   * Coast" does not also have to invent `central-coast`.
   */
  async createZone(input: ZoneCreate, caller: Caller): Promise<ZoneSummary> {
    assertZoneAdmin(caller);

    const slug = slugify(input.label);
    if (slug === '') {
      throw AppError.validation('That name cannot be turned into an id', [
        { path: 'label', message: 'Use at least one letter or digit' },
      ]);
    }

    /*
     * 409 rather than 422: the request is well-formed, it just lost a race with
     * a zone that already exists.
     *
     * ⚠️ `findZoneBySlug` sees ARCHIVED zones, and must. A retired zone still
     * owns its rate rows in `zonerates`, so reissuing its slug would hand a
     * brand-new zone a price list nobody set.
     */
    const clash = await settingsRepository.findZoneBySlug(slug);
    if (clash) {
      throw AppError.conflict(
        clash.archived
          ? `"${clash.label}" was retired rather than deleted, and still holds its old prices. Restore it instead of creating it again.`
          : `A zone called "${clash.label}" already exists`,
      );
    }

    /*
     * ── No source means no prices yet (20 Nov) ────────────────────────────
     * It used to be refused for any zone but the first, because an unpriced
     * zone surfaced weeks later as a 503 on a booking. That failure is gone:
     * the settings screen marks the zone "Needs prices" on every card that
     * lacks it, "Set prices" fills them in one table, and a booking there is
     * refused on the suburb with a sentence saying so. Prices belong on the
     * rate cards, so the zone form asks for a name only.
     */
    const source =
      input.copyRatesFromZoneId === null
        ? null
        : await settingsRepository.findZone(input.copyRatesFromZoneId);

    if (input.copyRatesFromZoneId !== null && !source) {
      throw AppError.validation('Pick a zone to copy prices from', [
        { path: 'copyRatesFromZoneId', message: 'Choose one of the zones from the list' },
      ]);
    }

    const { id, rowsCopied } = await settingsRepository.createZoneCopyingRates({
      slug,
      label: input.label.trim(),
      displayOrder: await settingsRepository.nextZoneDisplayOrder(),
      copyRatesFromZoneId: source?.id ?? null,
      adjustServiceCharge: input.adjustServiceCharge,
      adjustRatePerM2: input.adjustRatePerM2,
    });

    /*
     * Zero copied rows is a real state on an install where no card has a
     * schedule yet — allowed rather than refused, for the same reason
     * `settingsRepository.get()` no longer throws on an empty database: this is
     * the screen where that gets fixed. Logged at `warn` because the zone prices
     * nothing until a schedule is issued, and nobody would otherwise be told.
     */
    if (source === null) {
      log.info({ zoneId: id, slug }, 'zone created — no prices yet, set them per card');
    } else if (rowsCopied === 0) {
      log.warn(
        { zoneId: id, slug, copiedFrom: source.slug },
        'zone created with NO rates — no card had a schedule to copy',
      );
    } else {
      log.info({ zoneId: id, slug, copiedFrom: source?.slug ?? null, rowsCopied }, 'zone created');
    }

    return findZoneOrThrow(id);
  },

  /**
   * A zone's prices on rate cards that have none for it (20 Nov) — "Set prices".
   *
   * All or nothing: every card is checked before anything is written, so a
   * refusal on the third card never leaves the first two half-done. A card that
   * already prices the zone is refused by name — changing a price is "Change
   * prices", which keeps the old one as history; this never overwrites.
   */
  async setZonePrices(
    zoneId: string,
    input: ZonePricesSet,
    caller: Caller,
  ): Promise<ZonePricesResult> {
    assertWriter(caller);
    const zone = await findZoneOrThrow(zoneId);
    if (zone.archived) {
      throw AppError.conflict(
        `${zone.label} is switched off. Switch it back on before pricing it.`,
      );
    }

    const elsewhere = input.cards.filter((card) => card.rate.zoneId !== zoneId);
    if (elsewhere.length > 0) {
      throw AppError.validation('Those prices are for another zone', [
        { path: 'cards', message: 'Reload the page and try again' },
      ]);
    }
    await assertItemRules(input.cards.map((card) => card.rate));

    const plans: Array<{
      rateCardId: string;
      rate: ZonePricesSet['cards'][number]['rate'];
      gaps: Array<{ from: Date; to: Date | null }>;
    }> = [];
    const problems: Array<{ path: string; message: string }> = [];
    for (const [index, entry] of input.cards.entries()) {
      const card = await assertCardExists(entry.rateCardId);
      const { windows, gaps } = await settingsRepository.zoneRateGaps(entry.rateCardId, zoneId);
      if (windows === 0) {
        problems.push({
          path: `cards.${String(index)}`,
          message: `${card.label} has no prices in force yet — give it prices with Change prices first`,
        });
      } else if (gaps.length === 0) {
        problems.push({
          path: `cards.${String(index)}`,
          message: `${card.label} already has prices for ${zone.label} — change them with Change prices`,
        });
      } else {
        plans.push({ rateCardId: entry.rateCardId, rate: entry.rate, gaps });
      }
    }
    if (problems.length > 0) {
      throw AppError.validation(problems[0]?.message ?? 'Check the prices', problems);
    }

    await withTransaction(
      async (session) => {
        for (const plan of plans) {
          await settingsRepository.fillZoneRates(plan.rateCardId, plan.rate, plan.gaps, session);
        }
      },
      { label: 'set-zone-prices' },
    );

    log.info(
      { zoneId, cards: plans.map((plan) => plan.rateCardId), by: caller.userId ?? null },
      'zone priced on rate cards',
    );
    return { pricedCardIds: plans.map((plan) => plan.rateCardId) };
  },

  /**
   * Renaming a zone.
   *
   * ⚠️ The slug and the id are NOT reachable from here, by design. They are the
   * key stored on every job, place, account, lead and rate row — changing one is
   * a five-collection migration, not an edit. The label is what anybody actually
   * wants to change, and it is safe: a charge-line description froze the zone's
   * name at quote time, so this never moves a word on an invoice already raised.
   */
  async renameZone(id: string, input: ZoneUpdate, caller: Caller): Promise<ZoneSummary> {
    assertZoneAdmin(caller);
    await findZoneOrThrow(id);

    await settingsRepository.renameZone(id, input.label.trim());
    log.info({ zoneId: id }, 'zone renamed');

    return findZoneOrThrow(id);
  },

  /**
   * The whole list, in the order it should read.
   *
   * ── Why the whole list, and not one zone's position ───────────────────────
   * Two `PATCH`es moving different zones can leave both claiming the same
   * position, and the sort is then whatever Mongo returns — which is the exact
   * bug the old `ZONES.indexOf` prevented by accident. Sending the whole order
   * makes that unrepresentable, and validating it against the register means a
   * stale tab cannot half-reorder anything.
   */
  async reorderZones(input: ZoneOrder, caller: Caller): Promise<ZoneSummary[]> {
    assertZoneAdmin(caller);

    const zones = await settingsRepository.allZones();
    const known = new Set(zones.map((zone) => zone.id));
    const sent = new Set(input.zoneIds);

    if (sent.size !== input.zoneIds.length) {
      throw AppError.validation('That order lists a zone twice', [
        { path: 'zoneIds', message: 'Send each zone exactly once' },
      ]);
    }

    const unknown = input.zoneIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw AppError.validation('That order names something that is not a zone', [
        { path: 'zoneIds', message: 'Reload the page and try again' },
      ]);
    }

    const missing = zones.filter((zone) => !sent.has(zone.id));
    if (missing.length > 0) {
      throw AppError.validation('That order is missing a zone', [
        {
          path: 'zoneIds',
          message: `${missing.map((zone) => zone.label).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in the list — reload the page and try again`,
        },
      ]);
    }

    await settingsRepository.reorderZones(input.zoneIds);
    log.info({ count: input.zoneIds.length }, 'zones reordered');

    return settingsRepository.allZones();
  },

  /**
   * Retire a zone. It is never deleted.
   *
   * ── Why archive and not delete ────────────────────────────────────────────
   * Three reasons, any one of them sufficient. Jobs are never deleted, so a
   * job-count guard would refuse a delete permanently after one pickup — a
   * "delete" that is always refused is not a feature. A deleted document leaves
   * a dangling `zoneId` on five collections and a financial report unable to
   * name its own rows. And freeing the slug would let a new zone silently adopt
   * the old one's rate rows.
   *
   * ⚠️ Jobs and leads are deliberately NOT guards. Both are history: a job
   * carries its own frozen `appliedRate` and never reads the zone table again.
   * Guarding on them would mean a zone with any past work could never be
   * retired — which is every zone anybody would ever want to retire. Their
   * counts ride on `ZoneSummary` so the screen can warn instead.
   */
  async archiveZone(id: string, caller: Caller): Promise<ZoneSummary> {
    assertZoneAdmin(caller);

    const zone = await findZoneOrThrow(id);
    // Retiring a retired zone is not an error; it is the state being asked for.
    if (zone.archived) return zone;

    /*
     * 1. The last one standing. A platform with no zones cannot price or book
     *    anything, and the failure would surface on a booking form rather than
     *    here.
     */
    if ((await settingsRepository.countActiveZones()) <= 1) {
      throw AppError.conflict(
        'This is the only zone left. A booking has to be priced in a zone, so add another one before retiring this.',
      );
    }

    /*
     * 2. Suburbs still in it — the guard that matters.
     *
     * ⚠️ A suburb in a retired zone is still in the picker, so the office books
     * a job into a zone no future schedule will price, and the booking is
     * refused at quote time with a 503 naming the zone — weeks after the
     * decision that caused it.
     */
    if (zone.placeCount > 0) {
      throw AppError.conflict(
        `${String(zone.placeCount)} suburb${zone.placeCount === 1 ? ' is' : 's are'} still in this zone. Move ${zone.placeCount === 1 ? 'it' : 'them'} to another zone first.`,
      );
    }

    /*
     * 3. Customers whose primary zone this is. Cosmetic on its own —
     *    `primaryZoneId` prices nothing, the job's own zone does — but it shows
     *    on the customer record and the accounts grid, and an account naming a
     *    zone the business no longer services is a support call.
     */
    if (zone.accountCount > 0) {
      throw AppError.conflict(
        `${String(zone.accountCount)} customer${zone.accountCount === 1 ? ' has' : 's have'} this as their primary zone. Move ${zone.accountCount === 1 ? 'them' : 'them'} to another zone first.`,
      );
    }

    await settingsRepository.setZoneArchived(id, true);
    log.info({ zoneId: id, jobs: zone.jobCount }, 'zone retired — historical records keep it');

    return findZoneOrThrow(id);
  },

  /** Put a retired zone back into service, with the prices it always had. */
  async restoreZone(id: string, caller: Caller): Promise<ZoneSummary> {
    assertZoneAdmin(caller);
    await findZoneOrThrow(id);

    await settingsRepository.setZoneArchived(id, false);
    log.info({ zoneId: id }, 'zone restored');

    return findZoneOrThrow(id);
  },

  /**
   * A new rate card, with its opening schedule.
   *
   * Mongo gives it its id (5 Nov) — nothing is derived from the label any
   * more, and nothing links to a card by its name.
   */
  async createRateCard(input: RateCardCreate, caller: Caller): Promise<RateCardSummary> {
    assertWriter(caller);
    await assertPricesEveryZone(input.zones);

    /*
     * Two cards with one name could not be told apart on a customer — the
     * pickers list cards by name — so the name stays unique, as it was while
     * it was also the id. 409: well-formed, but it clashes with what exists.
     */
    if (await settingsRepository.findRateCardByLabel(input.label)) {
      throw AppError.conflict(`A rate card called "${input.label}" already exists`);
    }

    const id = await settingsRepository.createRateCard({
      label: input.label,
      effectiveFrom: input.effectiveFrom,
      zones: input.zones,
    });

    log.info({ rateCardId: id, effectiveFrom: input.effectiveFrom }, 'rate card created');
    return findCardOrThrow(id);
  },

  /**
   * A card's own prices for additional charges (Matt, 16 Nov: "Additional
   * Charges need to be on the rate card so they can be different for different
   * customers"). Blank goes back to the standard price.
   *
   * Prices a charge from the moment it is raised; a charge already on a job
   * keeps what it was raised at.
   */
  async setRateCardServicePrices(
    id: string,
    input: RateCardServicePricesWrite,
    caller: Caller,
  ): Promise<RateCardSummary> {
    assertWriter(caller);
    await assertCardExists(id);

    const services = await settingsRepository.additionalServiceIndex();
    const seen = new Set<string>();
    const prices: Array<{ additionalServiceId: string; value: string }> = [];

    for (const [index, entry] of input.prices.entries()) {
      const service = services.get(entry.code);
      if (!service) {
        throw AppError.validation('A charge on the list no longer exists — reload and try again', [
          { path: `prices.${String(index)}.code`, message: `No charge "${entry.code}"` },
        ]);
      }
      if (seen.has(entry.code)) {
        throw AppError.validation(`${service.label} is on the list twice`, [
          { path: `prices.${String(index)}.code`, message: 'Give each charge one price' },
        ]);
      }
      seen.add(entry.code);
      if (entry.value === null) continue;
      assertPercentageInRange(service.kind, entry.value);
      prices.push({ additionalServiceId: service.id, value: entry.value });
    }

    /*
     * A switched-off charge is not on the card's Charges tab, so the tab never
     * sends it — and "left out" means "back to the standard price". Its own
     * price is kept instead (27 Nov), for the day it is switched back on.
     */
    const keep = [...services.entries()]
      .filter(([code, service]) => !service.active && !seen.has(code))
      .map(([, service]) => service.id);

    await settingsRepository.setCardServicePrices(id, prices, keep);
    log.info(
      { rateCardId: id, prices: prices.length, by: caller.name },
      'card charge prices saved',
    );
    return findCardOrThrow(id);
  },

  async renameRateCard(
    id: string,
    input: RateCardUpdate,
    caller: Caller,
  ): Promise<RateCardSummary> {
    assertWriter(caller);
    await assertCardExists(id);

    await settingsRepository.renameRateCard(id, input.label);
    return findCardOrThrow(id);
  },

  /**
   * ⚠️ Issue a new schedule (M6.2) — the only way a rate ever changes.
   *
   * ── The three refusals, and why each one is a refusal ─────────────────────
   * All of them protect the same invariant: a figure on an invoice the customer
   * has seen must never move.
   *
   *  1. **A duplicate start date.** Two schedules opening on the same day is
   *     ambiguous, and `card_zone_from_unique` would reject it with a
   *     duplicate-key error the caller cannot read. Refusing here says which
   *     date is the problem.
   *
   *  2. **Back-dating behind an invoiced job.** This is the important one. A
   *     schedule starting before a job that has already been invoiced means the
   *     rate tables now disagree with a document in a builder's accounts payable
   *     system. The job's own snapshot keeps the INVOICE honest, but the
   *     disagreement itself is a reconciliation nobody can win, so it is
   *     refused outright rather than warned about.
   *
   *  3. **Back-dating at all is allowed otherwise**, because correcting a rate
   *     that was keyed wrong last week — before anything was billed — is a
   *     legitimate and fairly common fix. Forbidding every back-date would push
   *     that correction into a database console.
   */
  async issueSchedule(
    id: string,
    input: RateScheduleCreate,
    caller: Caller,
  ): Promise<RateCardSummary> {
    assertWriter(caller);
    await assertCardExists(id);
    await assertPricesEveryZone(input.zones);

    const starts = await settingsRepository.scheduleStarts(id);
    if (starts.includes(input.effectiveFrom)) {
      throw AppError.validation('That card already has a schedule starting on that date', [
        {
          path: 'effectiveFrom',
          message: 'Pick a different start date, or delete the card and start again',
        },
      ]);
    }

    const earliestInvoiced = await settingsRepository.earliestInvoicedDateOnCard(id);
    if (earliestInvoiced !== null && input.effectiveFrom <= earliestInvoiced) {
      throw AppError.conflict(
        `This card has already invoiced work from ${earliestInvoiced}. A schedule starting on or before that date would disagree with an invoice the customer already has — start it after ${earliestInvoiced} instead.`,
      );
    }

    await settingsRepository.issueSchedule(id, input.effectiveFrom, input.zones);

    log.info(
      { rateCardId: id, effectiveFrom: input.effectiveFrom },
      'rate schedule issued — previous schedule closed',
    );
    return findCardOrThrow(id);
  },

  /**
   * Retire a rate card.
   *
   * Refused while any account names it — an account with a dangling card would
   * fail to price its next booking, and the failure would surface on a booking
   * form rather than here. `default` is refused unconditionally because
   * `resolveRate` falls back to it.
   *
   * Jobs already priced on the card are unaffected: each carries its own frozen
   * snapshot, which is what makes retiring a card safe at all.
   */
  async deleteRateCard(id: string, caller: Caller): Promise<void> {
    assertWriter(caller);
    const card = await assertCardExists(id);

    if (card.isDefault) {
      throw AppError.conflict(
        'The default card cannot be deleted — every other card falls back to it when a zone has no rate',
      );
    }

    const accountCount = await settingsRepository.countAccountsOnRateCard(id);
    if (accountCount > 0) {
      throw AppError.conflict(
        `${String(accountCount)} account${accountCount === 1 ? '' : 's'} still price against this card. Move them to another card first.`,
      );
    }

    await settingsRepository.deleteRateCard(id);
    log.info({ rateCardId: id }, 'rate card deleted');
  },

  /**
   * M6.2 — remove a schedule that was issued by mistake.
   *
   * ── The two refusals, and why they are the only two ───────────────────────
   * Issuing a schedule is safe because it never changes a price that has been
   * used. Removing one is the opposite: it can, so it is allowed in exactly the
   * case where it cannot.
   *
   *  1. **It must not be in force, or past.** Only a schedule that starts in the
   *     FUTURE can go. One that covers today is pricing bookings being taken
   *     right now, and one that has passed priced jobs that were invoiced on it.
   *     "I typed 2026 instead of 2027" is the mistake this exists for, and that
   *     mistake is always in the future.
   *
   *  2. **It must not be the card's only schedule.** Deleting the last one
   *     leaves a card that prices nothing, and every quote against it silently
   *     falls back to the default card — a mispricing nobody would see. Deleting
   *     the CARD is the operation for that, and it already refuses while
   *     accounts point at it.
   *
   * The repository reopens the previous schedule as part of the same removal,
   * so the card is left exactly as it was before the mistake.
   */
  async deleteSchedule(
    id: string,
    effectiveFrom: string,
    caller: Caller,
  ): Promise<RateCardSummary> {
    assertWriter(caller);
    await assertCardExists(id);

    const starts = await settingsRepository.scheduleStarts(id);
    if (!starts.includes(effectiveFrom)) {
      throw AppError.notFound(`That card has no schedule starting on ${effectiveFrom}`);
    }

    if (starts.length === 1) {
      throw AppError.conflict(
        'This is the card’s only schedule. A card with no rates prices nothing — delete the card itself, or issue a replacement schedule first.',
      );
    }

    if (effectiveFrom <= todayInSydney()) {
      throw AppError.conflict(
        effectiveFrom === todayInSydney()
          ? 'That schedule is in force today — issue a new one instead of removing this.'
          : `That schedule started on ${effectiveFrom} and may have priced work already. Only a schedule that has not started yet can be removed.`,
      );
    }

    await settingsRepository.deleteSchedule(id, effectiveFrom);

    log.info({ rateCardId: id, effectiveFrom }, 'future rate schedule removed');
    return findCardOrThrow(id);
  },

  /* ── Additional services (M6.5) ────────────────────────────────────────── */

  /**
   * Add a charge type (Matt, 27 Nov: "how do I change what options are in
   * there?").
   *
   * The office's own type — no `code` — gets one made from its name
   * (`custom-skip-hire`), which never changes when it is renamed: job charges
   * and the Xero lookup are keyed by it. With a `code`, a built-in the system
   * relies on is put back on the list, with the behaviour it ships with.
   */
  async createAdditionalService(
    input: AdditionalServiceCreate,
    caller: Caller,
  ): Promise<AdditionalServiceSetting> {
    assertWriter(caller);

    const names = await settingsRepository.allServiceNames();
    assertNameFree(input.label, names, null);
    assertPercentageInRange(input.kind, input.value);

    let code: string;
    let requiresApproval = input.requiresApproval;
    let origin = { driverRaisable: false, systemGenerated: false };

    if (input.code !== undefined) {
      const system = systemChargeType(input.code);
      if (!system || !(RESTORABLE_CODES as readonly string[]).includes(input.code)) {
        throw AppError.validation('Only a built-in charge can be put back', [
          { path: 'code', message: 'Add your own charge with just a name' },
        ]);
      }
      const present = names.find((name) => name.code === input.code);
      if (present) {
        throw AppError.conflict(
          `"${present.label}" is already on the list — edit it there instead of adding it again`,
        );
      }
      if (input.kind !== 'fixed') {
        throw AppError.validation(`${BUILT_IN_CHARGE_LABELS[input.code]} is a fixed amount`, [
          { path: 'kind', message: 'Charge it as a fixed amount' },
        ]);
      }
      code = input.code;
      origin = SYSTEM_ORIGINS[input.code];
      if (system.alwaysNeedsApproval) requiresApproval = true;
    } else {
      code = await newCustomCode(input.label, names);
    }

    try {
      await settingsRepository.createAdditionalService(
        { ...input, code, requiresApproval },
        origin,
      );
    } catch (error) {
      // Two people adding the same name at the same moment: the code is unique.
      if ((error as { code?: unknown } | null)?.code === 11000) {
        throw AppError.conflict(
          `There's already a charge called "${input.label.trim()}" — reload the list and use a different name`,
        );
      }
      throw error;
    }
    log.info(
      { code, kind: input.kind, by: caller.name, builtIn: input.code !== undefined },
      'charge type added',
    );

    return findServiceOrThrow(code);
  },

  /**
   * Reprice or rename a charge type.
   *
   * ⚠️ Reachable for the built-ins too, and deliberately so: repricing the
   * futile fee from $120 to $135 is the single most likely thing anybody will
   * ever do on this screen, and renaming one is what Matt asked for (27 Nov).
   *
   * A new name reaches the NEXT charge raised: every charge already on a job
   * carries the wording it was raised with, and so do their invoices.
   *
   * `kind` is not in the payload — see the note on the update schema.
   */
  async updateAdditionalService(
    code: string,
    input: AdditionalServiceUpdate,
    caller: Caller,
  ): Promise<AdditionalServiceSetting> {
    assertWriter(caller);

    const existing = await settingsRepository.findAdditionalService(code);
    if (!existing) throw AppError.notFound(`No charge is configured for "${code}"`);

    // Only a NEW name is checked, so an older duplicate never blocks a repricing.
    if (nameKey(input.label) !== nameKey(existing.label)) {
      assertNameFree(input.label, await settingsRepository.allServiceNames(), code);
    }

    if (existing.approvalLocked && !input.requiresApproval) {
      throw AppError.validation(`${existing.label} always needs approval`, [
        {
          path: 'requiresApproval',
          message: existing.systemNote ?? 'The system raises it, and it always goes to Approvals',
        },
      ]);
    }

    assertPercentageInRange(existing.kind, input.value);

    /*
     * ⚠️ The "a system charge cannot be driver-raisable" refusal used to sit
     * here. It is gone because the thing it refused is now unrepresentable:
     * `driverRaisable` left the write contract along with the checkbox that
     * set it, so no request can ask for it. A rule enforced by a shape that
     * cannot express the mistake is stronger than one enforced by a check.
     */

    await settingsRepository.updateAdditionalService(code, {
      ...input,
      // Fixed on for the driver's and the system's types — see `approvalLocked`.
      requiresApproval: existing.approvalLocked ? true : input.requiresApproval,
    });
    log.info(
      {
        code,
        value: input.value,
        by: caller.name,
        ...(input.label.trim() !== existing.label ? { renamedFrom: existing.label } : {}),
      },
      'charge type updated',
    );

    return findServiceOrThrow(code);
  },

  /**
   * Switch a charge type off, or back on (Matt, 27 Nov: switch off the ones he
   * doesn't use).
   *
   * Off, it is no longer offered on "Add charge" — the job's or the invoice's
   * — and a booking stops adding it (out of area). Everything already raised
   * is untouched: approved, edited, removed and invoiced exactly as before,
   * with its Xero codes. A rate card's own price for it is kept.
   */
  async setAdditionalServiceActive(
    code: string,
    input: AdditionalServiceActive,
    caller: Caller,
  ): Promise<AdditionalServiceSetting> {
    assertWriter(caller);

    const existing = await settingsRepository.findAdditionalService(code);
    if (!existing) throw AppError.notFound(`No charge is configured for "${code}"`);

    if (!input.active && !existing.canSwitchOff) {
      throw AppError.conflict(
        `${existing.label} can't be switched off. ${existing.systemNote ?? 'The system relies on it.'}`,
      );
    }
    // Already as asked: the state being asked for, not an error.
    if (existing.active === input.active) return existing;

    await settingsRepository.setAdditionalServiceActive(code, input.active);
    log.info({ code, active: input.active, by: caller.name }, 'charge type switched');

    return findServiceOrThrow(code);
  },

  /**
   * Remove a charge type.
   *
   * The built-ins are refused: the application looks each one up by literal
   * code, so deleting one turns a driver tapping "Report contamination" into a
   * 500 rather than shortening a list on this screen. So is a type already
   * charged on a job — its invoices name it. Both can be switched off instead,
   * where switching off is allowed.
   */
  async deleteAdditionalService(code: string, caller: Caller): Promise<void> {
    assertWriter(caller);

    const existing = await settingsRepository.findAdditionalService(code);
    if (!existing) throw AppError.notFound(`No charge is configured for "${code}"`);

    if (systemChargeType(code)) {
      throw AppError.conflict(
        existing.canSwitchOff
          ? `${existing.label} is built in, so it can't be deleted. Switch it off instead.`
          : `${existing.label} is built in, so it can't be deleted. ${existing.systemNote ?? ''}`.trim(),
      );
    }

    const usedOnJobs = await settingsRepository.countChargesWithCode(code);
    if (usedOnJobs > 0) {
      throw AppError.conflict(
        `${existing.label} is on ${String(usedOnJobs)} job${usedOnJobs === 1 ? '' : 's'} and their invoices, so it can't be deleted. Switch it off instead — it stops being offered, and those jobs keep it.`,
      );
    }

    await settingsRepository.deleteAdditionalService(code);
    log.info({ code, by: caller.name }, 'charge type deleted');
  },

  /* ── The lists the driver app asks from (Matt, 21 Oct) ──────────────────── */

  async driverLists(caller: Caller): Promise<DriverLists> {
    assertStaff(caller);
    return settingsRepository.driverLists();
  },

  /**
   * Save one list.
   *
   * ⚠️ Every option already on the list must come back, with the same wording.
   * Jobs and reports store an option's key and read its wording from here, so
   * removing one would leave old records blank and rewording one would change
   * what a driver answered last month. Retiring is switching off; new wording
   * is a new option.
   */
  async saveDriverList(
    name: DriverListName,
    input: DriverListWrite,
    caller: Caller,
  ): Promise<DriverListOption[]> {
    assertStaff(caller);
    if (!caller.roles.includes('super-admin')) {
      throw AppError.forbidden('Only an administrator can change what drivers are asked');
    }

    const current = (await settingsRepository.driverLists())[name];
    const options = resolveDriverList(current, input.options);

    await settingsRepository.saveDriverList(name, options, {
      userId: caller.userId ?? null,
      name: caller.name ?? 'An administrator',
    });
    log.info({ list: name, options: options.length }, 'driver list saved');
    return options;
  },
};

/**
 * Check a list as written against the list as stored, and name any new option.
 *
 * Exported for the tests: the rules are the whole of this feature, and they are
 * easier to read as cases than through a database.
 */
export function resolveDriverList(
  current: readonly DriverListOption[],
  written: DriverListWrite['options'],
): DriverListOption[] {
  const issues: { path: string; message: string }[] = [];
  const byKey = new Map(current.map((option) => [option.key, option]));
  const taken = new Set(current.map((option) => option.key));
  const seen = new Set<string>();

  const options = written.map((option, index): DriverListOption => {
    if (option.key === null) {
      const key = uniqueKey(option.label, taken);
      taken.add(key);
      return { key, label: option.label, active: option.active };
    }

    const stored = byKey.get(option.key);
    if (!stored) {
      issues.push({
        path: `options.${String(index)}.key`,
        message: 'This option is not on the list — reload and try again',
      });
    } else if (stored.label !== option.label) {
      issues.push({
        path: `options.${String(index)}.label`,
        message: `"${stored.label}" can't be reworded — switch it off and add the new wording`,
      });
    }
    if (seen.has(option.key)) {
      issues.push({ path: `options.${String(index)}.key`, message: 'This option is listed twice' });
    }
    seen.add(option.key);
    return { key: option.key, label: option.label, active: option.active };
  });

  for (const stored of current) {
    if (!seen.has(stored.key)) {
      issues.push({
        path: 'options',
        message: `"${stored.label}" can't be removed — switch it off instead`,
      });
    }
  }

  const activeLabels = new Set<string>();
  options.forEach((option, index) => {
    if (!option.active) return;
    const label = option.label.toLowerCase();
    if (activeLabels.has(label)) {
      issues.push({
        path: `options.${String(index)}.label`,
        message: `"${option.label}" is already on the list`,
      });
    }
    activeLabels.add(label);
  });

  if (activeLabels.size === 0) {
    issues.push({ path: 'options', message: 'Keep at least one option switched on' });
  }

  if (issues.length > 0) {
    throw AppError.validation(issues[0]?.message ?? 'The list could not be saved', issues);
  }
  return options;
}

/** A key for a new option: its wording as a slug, numbered if that is taken. */
function uniqueKey(label: string, taken: ReadonlySet<string>): string {
  const base = slugify(label) || 'option';
  let key = base;
  for (let n = 2; taken.has(key); n += 1) key = `${base}-${String(n)}`;
  return key;
}

/* ── Guards ──────────────────────────────────────────────────────────────── */

/**
 * Who may READ the settings.
 *
 * ⚠️ This was a denylist — it refused customer roles and admitted everything
 * else, which silently included DRIVERS. The comment on the route reasons
 * entirely about office staff needing the rate cards on screen while they book
 * a job; drivers were never the case it had in mind, they simply were not
 * customers.
 *
 * What that handed a driver’s phone: all seven rate cards with the service
 * charge and per-m² rate for every zone, the additional-services price list,
 * `assumedCostPerJob` — the figure every margin in the financial report is
 * computed from — and the bank BSB, account number and account name, which are
 * blank in development and are not in production.
 *
 * The driver app never asks for this endpoint, so naming the office roles
 * explicitly costs nothing. An allowlist also means the next role added to the
 * product does not inherit the price list by default.
 *
 * The allocator IS included: confirmed 2026-09-11 that an allocator seeing what
 * a job is worth is accepted — see the note on `OFFICE_ROLES` in the queues.
 */
const SETTINGS_READERS = new Set<Role>(['super-admin', 'operations', 'office-staff', 'allocator']);

function assertStaff(caller: Caller): void {
  if (caller.roles.some((role) => SETTINGS_READERS.has(role))) return;

  if (caller.roles.some((role) => CUSTOMER_ROLES.has(role))) {
    // Plain 403 here rather than the 404 the accounts domain uses: settings are
    // not a row whose existence is a secret, and pretending the endpoint is
    // missing would just make a support call harder.
    throw AppError.forbidden('Platform settings are not available on a customer account');
  }

  throw AppError.forbidden('Pricing and invoicing settings are for the office');
}

function assertWriter(caller: Caller): void {
  assertStaff(caller);
  if (!caller.roles.some((role) => WRITERS.has(role))) {
    throw AppError.forbidden('Only an administrator can change platform settings');
  }
}

/**
 * Zone administration is tighter than the rest of this file.
 *
 * ⚠️ `WRITERS` above admits operations, because repricing a card or renaming a
 * template is day-to-day office work. A zone is not: adding one writes a rate
 * row on every card for every schedule they have ever had, and retiring one
 * decides where the business goes. That is an administrator's call, so the route
 * gate says so and this says it again — the same double-gate the rest of the
 * domain uses, at a tighter setting.
 */
function assertZoneAdmin(caller: Caller): void {
  assertStaff(caller);
  if (!caller.roles.includes('super-admin')) {
    throw AppError.forbidden('Only an administrator can change the service zones');
  }
}

async function findZoneOrThrow(id: string): Promise<ZoneSummary> {
  const zone = await settingsRepository.findZone(id);
  if (!zone) throw AppError.notFound(`No zone is configured for "${id}"`);
  return zone;
}

/**
 * Every zone that exists must be priced, in one go.
 *
 * ── Why this is here and not in the schema ────────────────────────────────
 * It WAS in the schema — `.length(ZONES.length)` plus a refine over the enum.
 * Neither is expressible once zones are a collection, because `@plastago/shared`
 * is a contract package with no I/O.
 *
 * ── Why it reads the zones rather than counting them ──────────────────────
 * The refusal has to NAME what is missing. "Price all 4 zones" sends an
 * administrator back to a form to count rows; "Newcastle has no price on this
 * schedule" sends them to the field. Every issue is at `path: 'zones'` so the
 * form attaches it to the rate table rather than to the page.
 *
 * This is also a STRONGER check than the one it replaced, which counted to three
 * and would have accepted a schedule that priced Sydney three times.
 *
 * ⚠️ Archived zones are deliberately not required. A retired zone must not block
 * every future rate change; its historical rows still resolve for a reissued
 * invoice, which is the only thing that still reads them.
 */
async function assertPricesEveryZone(rates: readonly ZoneRateInput[]): Promise<void> {
  const zones = await settingsRepository.activeZones();
  const priced = new Set(rates.map((rate) => rate.zoneId));

  const missing = zones.filter((zone) => !priced.has(zone.id));
  if (missing.length > 0) {
    throw AppError.validation(
      'Every zone needs a rate',
      missing.map((zone) => ({
        path: 'zones',
        message: `${zone.label} has no price on this schedule`,
      })),
    );
  }

  /*
   * A rate naming something that is not a zone.
   *
   * ⚠️ Newly reachable: `zonerates.zoneId` has no Mongoose `enum` any more, so
   * without this the row would insert cleanly and price nothing, and the only
   * symptom would be a rate table with a row nobody recognises.
   */
  const known = new Set(zones.map((zone) => zone.id));
  const unknown = rates.filter((rate) => !known.has(rate.zoneId));
  if (unknown.length > 0) {
    throw AppError.validation(
      'That is not a zone',
      unknown.map((rate) => ({
        path: 'zones',
        message: `"${rate.zoneId}" is not one of the zones — reload the page and try again`,
      })),
    );
  }

  await assertItemRules(rates);
}

/**
 * The freight-item rules on a zone's prices, shared by "Change prices" and
 * "Set prices" (20 Nov): own figures only for Multi Rate items, a price only
 * for Single Rate ones.
 */
async function assertItemRules(rates: readonly ZoneRateInput[]): Promise<void> {
  /*
   * Own figures for a freight item that is not Multi Rate (16 Nov) — a Single
   * Rate item has its one price above, and figures stored for it would price
   * nothing. A switched-off item may keep them, as with prices.
   */
  const ratedItems = rates.flatMap((rate) =>
    rate.itemRates.map((itemRate) => itemRate.freightItemId),
  );
  if (ratedItems.length > 0) {
    const multiRate = new Set(
      (await freightItemRepository.list())
        .filter((item) => item.pricing === 'plasterboard-rate')
        .map((item) => item.id),
    );
    const wrong = [...new Set(ratedItems)].filter((id) => !multiRate.has(id));
    if (wrong.length > 0) {
      throw AppError.validation(
        'Only Multi Rate freight items have their own service and weight charge',
        wrong.map(() => ({
          path: 'zones',
          message:
            'A service and weight charge is for a freight item that is not Multi Rate — reload and try again',
        })),
      );
    }
  }

  /*
   * A price for a freight item that is not a set-price item (Matt, 2 Nov).
   * Stored, it would price nothing and confuse whoever reads the table next.
   * A switched-off item may keep its price: re-issuing a schedule must not
   * have to drop it.
   */
  const named = rates.flatMap((rate) =>
    rate.itemPrices.map((itemPrice) => itemPrice.freightItemId),
  );
  if (named.length > 0) {
    const setPrice = new Set(
      (await freightItemRepository.list())
        .filter((item) => item.pricing === 'set-price')
        .map((item) => item.id),
    );
    const wrong = [...new Set(named)].filter((id) => !setPrice.has(id));
    if (wrong.length > 0) {
      throw AppError.validation(
        'Only Single Rate freight items have a price on a rate card',
        wrong.map(() => ({
          path: 'zones',
          message: 'A price is for a freight item that is not Single Rate — reload and try again',
        })),
      );
    }
  }
}

async function assertCardExists(
  id: string,
): Promise<NonNullable<Awaited<ReturnType<typeof settingsRepository.findRateCard>>>> {
  const card = await settingsRepository.findRateCard(id);
  if (!card) throw AppError.notFound('That rate card does not exist — it may have been deleted');
  return card;
}

/**
 * Re-read the card from the settings tree so the caller gets what was STORED.
 *
 * Not the input echoed back: `accountCount`, `deletable` and the closed window
 * on the previous schedule are all computed by the read, and a response
 * assembled from the request would show a schedule as open that the write had
 * just closed.
 */
async function findCardOrThrow(id: string): Promise<RateCardSummary> {
  const settings = await settingsRepository.get();
  const card = settings.pricing.rateCards.find((candidate) => candidate.id === id);
  if (!card) throw AppError.notFound(`No rate card is configured for "${id}"`);
  return card;
}

async function findServiceOrThrow(code: string): Promise<AdditionalServiceSetting> {
  const service = await settingsRepository.findAdditionalService(code);
  if (!service) throw AppError.notFound(`No charge is configured for "${code}"`);
  return service;
}

/* ── Charge type names and codes (27 Nov) ────────────────────────────────── */

/** A name as compared: case, and runs of spaces, do not make two names different. */
function nameKey(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-AU');
}

/**
 * Two types with one name would be two lines on an invoice nobody could tell
 * apart — and two entries in "Add charge" with no way to pick the right one.
 *
 * Switched-off types count: their name is still on jobs and invoices, and the
 * answer there is to switch the old one back on. Hidden extra load time does
 * not — the office cannot see it, so cannot be told to use it.
 */
function assertNameFree(
  label: string,
  names: ReadonlyArray<{ code: string; label: string; active: boolean }>,
  exceptCode: string | null,
): void {
  const key = nameKey(label);
  const clash = names.find(
    (name) =>
      name.code !== exceptCode && name.code !== 'extra-load-time' && nameKey(name.label) === key,
  );
  if (!clash) return;
  throw AppError.conflict(
    clash.active
      ? `There's already a charge called "${clash.label}" — use a different name`
      : `There's already a charge called "${clash.label}" — it is switched off. Switch it back on instead of adding it again.`,
  );
}

/**
 * The code for one of the office's own types, made from its name:
 * "Skip hire" → `custom-skip-hire`. Never shown, never changed by a rename.
 *
 * ⚠️ A code a job has EVER carried is not handed out again, even when its type
 * was deleted — that cannot happen today (a charged type is never deleted),
 * but a reused code would quietly attach someone's old charges to a new type.
 */
async function newCustomCode(
  label: string,
  names: ReadonlyArray<{ code: string }>,
): Promise<string> {
  const slug = label
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '');
  const base = `custom-${slug === '' ? 'charge' : slug}`;
  const taken = new Set(names.map((name) => name.code));

  for (let attempt = 1; attempt < 100; attempt += 1) {
    const candidate = attempt === 1 ? base : `${base}-${String(attempt)}`;
    if (taken.has(candidate) || isBuiltInChargeCode(candidate)) continue;
    if (await settingsRepository.codeEverCharged(candidate)) continue;
    return candidate;
  }
  throw AppError.conflict('Too many charges share that name — choose a different one');
}

/**
 * How a built-in put back on the list is raised — the values it is seeded
 * with (seed-settings.ts). A driver raises contamination and a futile pickup;
 * the system works out extra bags.
 */
const SYSTEM_ORIGINS: Record<
  (typeof RESTORABLE_CODES)[number],
  { driverRaisable: boolean; systemGenerated: boolean }
> = {
  'recycling-bags': { driverRaisable: false, systemGenerated: false },
  'extra-bags': { driverRaisable: false, systemGenerated: true },
  contamination: { driverRaisable: true, systemGenerated: false },
  'futile-pickup': { driverRaisable: true, systemGenerated: false },
  'out-of-area': { driverRaisable: false, systemGenerated: false },
};

/**
 * A percentage over 100 is almost always a typo for a fixed amount.
 *
 * `MoneySchema` already refuses negatives and nonsense, but it cannot know that
 * `10` means ten percent here and `1000` means a fuel levy ten times the job.
 * Zero is allowed: it is how a levy is switched off without deleting it.
 */
function assertPercentageInRange(kind: 'fixed' | 'percentage', value: string): void {
  if (kind !== 'percentage') return;

  if (Number(value) > 100) {
    throw AppError.validation('That percentage is above 100%', [
      {
        path: 'value',
        message: 'Enter the percentage itself — 10 for ten percent, not 1000',
      },
    ]);
  }
}

/**
 * A label into an id — "Metricon Homes" → `metricon-homes`.
 *
 * Returns an empty string when nothing usable survives, which the caller turns
 * into a field error rather than writing a card with a blank id.
 */
function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

/*
 * ── Why there is no timezone handling in this file ────────────────────────
 * Every date here is a `YYYY-MM-DD` string, and those compare correctly with
 * `<=` without knowing anything about offsets. A string becomes an instant in
 * exactly one place — `startOfSydneyDay`, in the repository — which is what
 * keeps "effective from 1 October" from starting at 11am on 30 September.
 */

/*
 * There is no sequence guard here any more, because there is no route that
 * could carry a sequence. `nextJobNumber` and `nextInvoiceNumber` are reachable
 * only through `settingsRepository.takeNextNumber()`, which advances them
 * atomically — so the thing the guard existed to refuse is now unrepresentable
 * rather than merely rejected. That is the stronger version of the same rule.
 */

/** Re-read a template from the settings tree, so counts and flags are real. */
async function findTemplateOrThrow(id: string): Promise<InvoiceTemplate> {
  const settings = await settingsRepository.get();
  const template = settings.invoicing.templates.find((candidate) => candidate.id === id);
  if (!template) throw AppError.notFound(`No invoice template is configured for "${id}"`);
  return template;
}

/* ── The preview's fiction (M7.5) ────────────────────────────────────────── */

/**
 * The site a preview claims to be about.
 *
 * ⚠️ Obviously invented, on purpose. A preview that used a plausible real
 * address is one somebody eventually mistakes for a real invoice — so the
 * estate is named "Sample Estate" and the number is a round 99999.
 */
const SAMPLE_JOB_CONTEXT = {
  siteName: 'Sample Estate, Lot 42',
  addressLine: '42 Example Road',
  suburb: 'Sydney',
  collectedOn: '2026-09-01',
  recoveredWeightKg: 1_240,
  expectedAreaM2: 823,
} as const;

/**
 * A believable invoice that is not anybody's.
 *
 * Deliberately exercises the parts of a layout that differ: several lines, a
 * per-unit quantity, a PO number and a weight — so the `detailed` and `compact`
 * drawings actually look different from `standard` in the preview, which is the
 * whole reason somebody opens it.
 */
function sampleInvoice(templateName: string, brandId: string): Invoice {
  return {
    id: '000000000000000000000000',
    invoiceNumber: 99_999,
    kind: 'base',
    status: 'draft',
    brandId,
    accountId: '000000000000000000000000',
    accountName: 'Sample Constructions Pty Ltd',
    jobId: null,
    jobNumber: 99_999,
    poNumber: 'PO-SAMPLE-001',
    issuedOn: '2026-09-01',
    dueOn: '2026-09-08',
    subtotalExGst: '351.75',
    gst: '35.18',
    totalIncGst: '386.93',
    paidAt: null,
    lines: [
      {
        id: '1',
        description: 'Service charge — Sydney',
        quantity: 1,
        unitRate: '220.00',
        amount: '220.00',
        raisedBy: null,
        removable: false,
      },
      {
        id: '2',
        description: 'Plasterboard — bagged (per m²)',
        quantity: 823,
        unitRate: '0.1600',
        amount: '131.68',
        raisedBy: null,
        removable: false,
      },
    ],
    templateName,
    pdfKey: null,
    sentAt: null,
    xeroState: 'not-synced',
    xeroLastSyncAt: null,
    xeroMessage: null,
    xeroSentAs: null,
    xeroSentAsReason: null,
    paymentTermsDays: 7,
    notes: 'This is a sample invoice, produced to preview a template. It is not a real invoice.',
    emails: [],
    editable: false,
    changes: [],
    weightBilling: null,
  };
}

/**
 * Delete an object without letting the failure reach the caller.
 *
 * An orphaned logo costs a few kilobytes; a settings save that fails because a
 * previous file could not be deleted costs the administrator their change.
 */
async function removeQuietly(key: string): Promise<void> {
  try {
    await getStorage().remove(key);
  } catch (error) {
    log.warn({ err: error, key }, 'old signature could not be removed — left in storage');
  }
}

/**
 * The shape of a key `buildKey` mints for the certificate signature (M9.5).
 *
 * `<prefix?>/settings/singleton/certificate-signature/<uuid>.<ext>` — the
 * prefix is optional because `S3_KEY_PREFIX` is. Anchored at the end so the
 * segment cannot be a substring of a longer directory name.
 */
const SIGNATURE_KEY_SEGMENT = /(?:^|\/)settings\/singleton\/certificate-signature\/[^/]+$/;
