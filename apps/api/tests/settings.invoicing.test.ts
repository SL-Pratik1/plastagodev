import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@plastago/shared';
import { BRAND, createFakeBrandRepository } from './helpers/fake-brands.js';
import { createFakeSettingsRepository } from './helpers/fake-settings.js';

/**
 * Invoice templates (M7.5).
 *
 * ── What these protect ───────────────────────────────────────────────────
 * The document a builder's accounts department receives. The failure mode
 * that matters is a template disappearing under an account: deleting one
 * silently moves that builder onto a different letterhead, weeks after the
 * change, and nobody connects the two.
 *
 * The letterhead itself — company, ABN, bank, logo — is per brand since 2 Nov
 * and is tested in `brands.service.test.ts`.
 */

let repo: ReturnType<typeof createFakeSettingsRepository>;
let brands: ReturnType<typeof createFakeBrandRepository>;

// GETTERS, not values: `vi.mock` factories hoist above every import.
vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return repo.repository;
  },
}));

vi.mock('../src/domains/brands/brand.repository.js', () => ({
  get brandRepository() {
    return brands.repository;
  },
}));

const { settingsService } = await import('../src/domains/settings/settings.service.js');

const ADMIN = { roles: ['super-admin'] as Role[], accountId: null };
const OFFICE = { roles: ['office-staff'] as Role[], accountId: null };

beforeEach(() => {
  repo = createFakeSettingsRepository();
  brands = createFakeBrandRepository();
});

/* ── Templates ───────────────────────────────────────────────────────────── */

describe('invoice templates', () => {
  const newTemplate = {
    name: 'Metricon Invoice',
    brandId: BRAND.plastago,
    showsWeight: true,
    layout: 'detailed' as const,
    accentColour: '#1a4d3a',
  };

  // 5 Nov: a template gets a Mongo id — it used to be a slug of its name.
  it('creates one with a database id, not one made from its name', async () => {
    const created = await settingsService.createInvoiceTemplate(newTemplate, ADMIN);

    expect(created.id).toMatch(/^[0-9a-f]{24}$/);
    expect(created.layout).toBe('detailed');
    expect(repo.calls.createdTemplates).toEqual([created.id]);
  });

  it('refuses a new template on an archived brand, or one that does not exist', async () => {
    // BrickGo is archived in the fake: no new letterhead work for a retired brand.
    await expect(
      settingsService.createInvoiceTemplate({ ...newTemplate, brandId: BRAND.brickgo }, ADMIN),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'brandId' }] });

    await expect(
      settingsService.createInvoiceTemplate(
        { ...newTemplate, brandId: '0000000000000000000000ff' },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'brandId' }] });

    expect(repo.calls.createdTemplates).toEqual([]);
  });

  it('accepts a name with no letters in it — the name is no longer the id', async () => {
    const created = await settingsService.createInvoiceTemplate({ ...newTemplate, name: '2027' }, ADMIN);

    expect(created.id).toMatch(/^[0-9a-f]{24}$/);
  });

  it('refuses a name another template already has, ignoring case', async () => {
    await settingsService.createInvoiceTemplate(newTemplate, ADMIN);

    await expect(
      settingsService.createInvoiceTemplate(
        { ...newTemplate, name: newTemplate.name.toUpperCase() },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(repo.calls.createdTemplates).toHaveLength(1);
  });

  it('renames and recolours one', async () => {
    const updated = await settingsService.updateInvoiceTemplate(
      '6b00000000000000000000a1',
      { ...newTemplate, name: 'PlastaGo Standard', accentColour: '#0f5c7a' },
      ADMIN,
    );

    expect(updated.name).toBe('PlastaGo Standard');
    expect(updated.accentColour).toBe('#0f5c7a');
  });

  it('404s on a template that does not exist', async () => {
    await expect(
      settingsService.updateInvoiceTemplate('no-such-template', newTemplate, ADMIN),
    ).rejects.toMatchObject({ status: 404 });
  });

  /*
   * ⚠️ The guard that matters. Deleting a template an account names would
   * move that builder onto a different letterhead silently — and nobody would
   * connect "why does this invoice look different?" to a settings change made
   * weeks earlier.
   */
  it('refuses to delete a template accounts still invoice on', async () => {
    repo.assignTemplate('6b00000000000000000000a1', 4);

    await expect(settingsService.deleteInvoiceTemplate('6b00000000000000000000a1', ADMIN)).rejects.toMatchObject({
      status: 409,
    });

    expect(repo.calls.deletedTemplates).toEqual([]);
  });

  it('deletes one nothing references', async () => {
    const created = await settingsService.createInvoiceTemplate(newTemplate, ADMIN);
    await settingsService.deleteInvoiceTemplate(created.id, ADMIN);

    expect(repo.calls.deletedTemplates).toEqual([created.id]);
  });

  it('404s when deleting one that does not exist', async () => {
    await expect(
      settingsService.deleteInvoiceTemplate('no-such-template', ADMIN),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a non-administrator on every write', async () => {
    await expect(
      settingsService.createInvoiceTemplate(newTemplate, OFFICE),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      settingsService.updateInvoiceTemplate('6b00000000000000000000a1', newTemplate, OFFICE),
    ).rejects.toMatchObject({ status: 403 });

    await expect(settingsService.deleteInvoiceTemplate('6b00000000000000000000a1', OFFICE)).rejects.toMatchObject({
      status: 403,
    });

    expect(repo.calls.createdTemplates).toEqual([]);
    expect(repo.calls.deletedTemplates).toEqual([]);
  });
});

/* ── Resolution ──────────────────────────────────────────────────────────── */

describe('resolving which template an invoice prints on', () => {
  it('uses the one the account names', async () => {
    const created = await settingsService.createInvoiceTemplate(
      {
        name: 'Clarendon Invoice',
        brandId: BRAND.plastago,
        showsWeight: false,
        layout: 'compact',
        accentColour: '#1a4d3a',
      },
      ADMIN,
    );

    const resolved = await repo.repository.resolveTemplateFor(created.id, BRAND.plastago);
    expect(resolved?.id).toBe(created.id);
  });

  /*
   * ⚠️ The fallback is by BRAND, not "the first row".
   *
   * An account with nothing chosen still has to render, and falling back to
   * whatever sorted first would put an EasyLift invoice on PlastaGo
   * letterhead — visibly wrong to the customer, invisible to us.
   */
  it('falls back within the brand when the account names nothing', async () => {
    await settingsService.createInvoiceTemplate(
      {
        name: 'EasyLift Invoice',
        brandId: BRAND.easylift,
        showsWeight: false,
        layout: 'standard',
        accentColour: '#0f5c7a',
      },
      ADMIN,
    );

    const resolved = await repo.repository.resolveTemplateFor(null, BRAND.easylift);
    expect(resolved?.brandId).toBe(BRAND.easylift);
  });

  /*
   * Matt, 6 Nov: the freight item decides the brand, so one customer can have
   * PlastaGo AND BrickGo invoices. Their chosen PlastaGo template must never
   * put PlastaGo letterhead on the BrickGo one.
   */
  it('ignores the customer’s chosen template on an invoice of another brand', async () => {
    const plastagoOwn = await settingsService.createInvoiceTemplate(
      {
        name: 'PlastaGo — weights shown',
        brandId: BRAND.plastago,
        showsWeight: true,
        layout: 'standard',
        accentColour: '#1a4d3a',
      },
      ADMIN,
    );
    await settingsService.createInvoiceTemplate(
      {
        name: 'EasyLift Invoice',
        brandId: BRAND.easylift,
        showsWeight: false,
        layout: 'standard',
        accentColour: '#0f5c7a',
      },
      ADMIN,
    );

    const easylift = await repo.repository.resolveTemplateFor(plastagoOwn.id, BRAND.easylift);
    expect(easylift?.brandId).toBe(BRAND.easylift);
    const plastago = await repo.repository.resolveTemplateFor(plastagoOwn.id, BRAND.plastago);
    expect(plastago?.id).toBe(plastagoOwn.id);
  });

  it('falls back by brand when the named template has since been deleted', async () => {
    // The account still points at a dead id. It must render, on its own brand.
    const resolved = await repo.repository.resolveTemplateFor('deleted-template', BRAND.plastago);
    expect(resolved?.brandId).toBe(BRAND.plastago);
  });

  it('returns null when the brand has no template at all', async () => {
    /*
     * A configuration gap, and the render service turns it into a refusal
     * rather than guessing. An invoice on the wrong letterhead is not
     * recallable.
     */
    const resolved = await repo.repository.resolveTemplateFor(null, BRAND.brickgo);
    expect(resolved).toBeNull();
  });
});

