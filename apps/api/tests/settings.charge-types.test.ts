import { AdditionalServiceCreateSchema, AdditionalServiceUpdateSchema } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@plastago/shared';
import { createFakeSettingsRepository } from './helpers/fake-settings.js';

/**
 * The office's own charge types (Matt, 27 Nov: "there's nowhere for me to edit
 * those") — the rules of the Settings list: adding one with just a name,
 * renaming, switching off, and the built-ins that are locked and why.
 *
 * What a charge of a custom type does on a job, an invoice and in Xero is in
 * `charge-types.integration.test.ts`; who may call these over HTTP is in
 * `settings.charge-types.routes.test.ts`.
 */

let repo: ReturnType<typeof createFakeSettingsRepository>;

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return repo.repository;
  },
}));

const { settingsService } = await import('../src/domains/settings/settings.service.js');

const ADMIN = { roles: ['super-admin'] as Role[], accountId: null, name: 'Matthew Browne' };
const OPS = { roles: ['operations'] as Role[], accountId: null, name: 'Ops' };

const skipHire = {
  label: 'Skip hire',
  kind: 'fixed' as const,
  value: '45.00',
  requiresApproval: false,
  xeroAccountCode: '200',
  xeroItemCode: 'SKIP',
};

beforeEach(async () => {
  repo = createFakeSettingsRepository();
  // The fake seeds six types; these three are on every real list (seed-settings.ts).
  const ordinary = { driverRaisable: false, systemGenerated: false };
  await repo.repository.createAdditionalService(
    { code: 'fuel-levy', label: 'Fuel levy', kind: 'fixed', value: '0.00', requiresApproval: false },
    ordinary,
  );
  await repo.repository.createAdditionalService(
    {
      code: 'fuel-levy-wisdom',
      label: 'Fuel levy — Wisdom',
      kind: 'fixed',
      value: '20.00',
      requiresApproval: false,
    },
    ordinary,
  );
  await repo.repository.createAdditionalService(
    { code: 'out-of-area', label: 'Out of area', kind: 'fixed', value: '2.00', requiresApproval: false },
    ordinary,
  );
  repo.calls.createdServices.length = 0;
});

async function listed(code: string) {
  const settings = await settingsService.get(ADMIN);
  return settings.pricing.additionalServices.find((service) => service.code === code);
}

describe('adding a charge type of the office’s own', () => {
  it('needs only a name — the server makes the code, and it is offered on Add charge', async () => {
    const created = await settingsService.createAdditionalService(skipHire, ADMIN);

    expect(created).toMatchObject({
      code: 'custom-skip-hire',
      label: 'Skip hire',
      kind: 'fixed',
      value: '45.00',
      requiresApproval: false,
      xeroAccountCode: '200',
      xeroItemCode: 'SKIP',
      active: true,
      canSwitchOff: true,
      approvalLocked: false,
      addable: true,
      deletable: true,
      systemNote: null,
      systemGenerated: false,
      driverRaisable: false,
    });
    expect((await listed('custom-skip-hire'))?.label).toBe('Skip hire');
  });

  it('adds a percentage type', async () => {
    const created = await settingsService.createAdditionalService(
      { label: 'Admin fee', kind: 'percentage', value: '5', requiresApproval: false },
      OPS,
    );
    expect(created).toMatchObject({ code: 'custom-admin-fee', kind: 'percentage', value: '5' });
  });

  it('lets Operations manage the list, as today', async () => {
    await expect(settingsService.createAdditionalService(skipHire, OPS)).resolves.toBeDefined();
  });

  it('makes a code from any name, accents and symbols included', async () => {
    const accented = await settingsService.createAdditionalService(
      { ...skipHire, label: 'Café — après 5pm (Sat)' },
      ADMIN,
    );
    expect(accented.code).toBe('custom-cafe-apres-5pm-sat');

    const symbols = await settingsService.createAdditionalService(
      { ...skipHire, label: '%%%' },
      ADMIN,
    );
    expect(symbols.code).toBe('custom-charge');
  });

  it('never hands out a code twice, nor one a job once carried', async () => {
    repo.chargeUsedOn('custom-skip-hire', 1); // an old charge with this code, its type long gone
    const first = await settingsService.createAdditionalService(skipHire, ADMIN);
    expect(first.code).toBe('custom-skip-hire-2');

    // A name that slugs the same, but reads differently — a different type.
    const second = await settingsService.createAdditionalService(
      { ...skipHire, label: 'Skip-hire!' },
      ADMIN,
    );
    expect(second.code).toBe('custom-skip-hire-3');
  });

  it('keeps a long name’s code within the limit', async () => {
    const created = await settingsService.createAdditionalService(
      { ...skipHire, label: 'A very long charge name that goes on and on for quite a while' },
      ADMIN,
    );
    expect(created.code.length).toBeLessThanOrEqual(40);
    expect(created.code).toMatch(/^custom-[a-z0-9-]+[a-z0-9]$/);
  });
});

describe('every name is its own', () => {
  it.each([
    ['the same name', 'Fuel levy'],
    ['another case', 'FUEL LEVY'],
    ['extra spaces', '  Fuel   levy '],
  ])('refuses %s as a new type', async (_, label) => {
    await expect(
      settingsService.createAdditionalService({ ...skipHire, label }, ADMIN),
    ).rejects.toMatchObject({
      status: 409,
      message: 'There\'s already a charge called "Fuel levy" — use a different name',
    });
    expect(repo.calls.createdServices).toEqual([]);
  });

  it('says to switch the old one back on when the clash is switched off', async () => {
    await settingsService.setAdditionalServiceActive('fuel-levy', { active: false }, ADMIN);
    await expect(
      settingsService.createAdditionalService({ ...skipHire, label: 'fuel levy' }, ADMIN),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/switched off\. Switch it back on/),
    });
  });

  it('refuses a rename onto another type’s name', async () => {
    const created = await settingsService.createAdditionalService(skipHire, ADMIN);
    await expect(
      settingsService.updateAdditionalService(
        created.code,
        { ...skipHire, label: 'Recycling Bags' },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('lets a type keep its own name, or change only its case', async () => {
    const created = await settingsService.createAdditionalService(skipHire, ADMIN);
    await expect(
      settingsService.updateAdditionalService(created.code, { ...skipHire, value: '50.00' }, ADMIN),
    ).resolves.toMatchObject({ value: '50.00' });
    await expect(
      settingsService.updateAdditionalService(
        created.code,
        { ...skipHire, label: 'SKIP HIRE' },
        ADMIN,
      ),
    ).resolves.toMatchObject({ label: 'SKIP HIRE' });
  });
});

describe('renaming', () => {
  it('renames any type, a built-in included, and keeps its code', async () => {
    const renamed = await settingsService.updateAdditionalService(
      'out-of-area',
      { label: 'Distance charge', value: '2.50', requiresApproval: false },
      ADMIN,
    );
    expect(renamed).toMatchObject({ code: 'out-of-area', label: 'Distance charge', value: '2.50' });
  });

  it('cannot change how a type is charged — the update has no kind', () => {
    const parsed = AdditionalServiceUpdateSchema.parse({
      label: 'Fuel levy',
      value: '10',
      requiresApproval: false,
      kind: 'percentage',
    });
    expect(parsed).not.toHaveProperty('kind');
  });
});

describe('switching a type off', () => {
  it('switches an ordinary type off and back on', async () => {
    const off = await settingsService.setAdditionalServiceActive(
      'fuel-levy',
      { active: false },
      ADMIN,
    );
    expect(off).toMatchObject({ active: false, addable: false });
    expect((await listed('fuel-levy'))?.active).toBe(false);

    const on = await settingsService.setAdditionalServiceActive(
      'fuel-levy',
      { active: true },
      ADMIN,
    );
    expect(on).toMatchObject({ active: true, addable: true });
  });

  it('switches off a custom type', async () => {
    const created = await settingsService.createAdditionalService(skipHire, ADMIN);
    await expect(
      settingsService.setAdditionalServiceActive(created.code, { active: false }, ADMIN),
    ).resolves.toMatchObject({ active: false });
  });

  it('switches Out of area off — Matt may (27 Nov)', async () => {
    await expect(
      settingsService.setAdditionalServiceActive('out-of-area', { active: false }, ADMIN),
    ).resolves.toMatchObject({ code: 'out-of-area', active: false });
  });

  it('answers with the type when it is already as asked, and writes nothing', async () => {
    await settingsService.setAdditionalServiceActive('fuel-levy', { active: true }, ADMIN);
    expect(repo.calls.switchedServices).toEqual([]);
  });

  it('404s for a type that is not on the list', async () => {
    await expect(
      settingsService.setAdditionalServiceActive('custom-nothing', { active: false }, ADMIN),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('the locked built-ins', () => {
  it.each(['recycling-bags', 'extra-bags', 'contamination', 'futile-pickup'])(
    'refuses to switch %s off, and says why',
    async (code) => {
      await expect(
        settingsService.setAdditionalServiceActive(code, { active: false }, ADMIN),
      ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/can't be switched off/) });
      expect(repo.calls.switchedServices).toEqual([]);
      expect((await listed(code))?.active).toBe(true);
    },
  );

  it.each(['extra-bags', 'contamination', 'futile-pickup'])(
    'keeps "needs approval" fixed on for %s',
    async (code) => {
      const before = await listed(code);
      expect(before).toMatchObject({ requiresApproval: true, approvalLocked: true });

      await expect(
        settingsService.updateAdditionalService(
          code,
          { label: before!.label, value: before!.value, requiresApproval: false },
          ADMIN,
        ),
      ).rejects.toMatchObject({ status: 422, issues: [{ path: 'requiresApproval' }] });
    },
  );

  it('still lets a locked built-in be renamed and repriced', async () => {
    await expect(
      settingsService.updateAdditionalService(
        'contamination',
        { label: 'Contamination fee', value: '95.00', requiresApproval: true },
        ADMIN,
      ),
    ).resolves.toMatchObject({ label: 'Contamination fee', value: '95.00', active: true });
  });

  it('marks each built-in on the list with what it does, and offers the right ones by hand', async () => {
    const settings = await settingsService.get(ADMIN);
    const byCode = new Map(settings.pricing.additionalServices.map((s) => [s.code, s]));

    expect(byCode.get('recycling-bags')).toMatchObject({
      canSwitchOff: false,
      deletable: false,
      addable: true,
    });
    expect(byCode.get('contamination')).toMatchObject({ canSwitchOff: false, addable: false });
    expect(byCode.get('futile-pickup')).toMatchObject({ canSwitchOff: false, addable: false });
    expect(byCode.get('extra-bags')).toMatchObject({ canSwitchOff: false, addable: false });
    expect(byCode.get('out-of-area')).toMatchObject({
      canSwitchOff: true,
      deletable: false,
      addable: true,
    });
    for (const code of ['recycling-bags', 'contamination', 'futile-pickup', 'out-of-area']) {
      expect(byCode.get(code)?.systemNote).toEqual(expect.any(String));
    }
    // The fuel levies are ordinary types (decided 27 Nov).
    expect(byCode.get('fuel-levy')).toMatchObject({
      canSwitchOff: true,
      deletable: true,
      approvalLocked: false,
      systemNote: null,
    });
  });

  it('refuses to delete Out of area — switch it off instead', async () => {
    await expect(
      settingsService.deleteAdditionalService('out-of-area', ADMIN),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Switch it off/) });
  });

  it('deletes an unused fuel levy — it is an ordinary type now', async () => {
    await settingsService.deleteAdditionalService('fuel-levy-wisdom', ADMIN);
    expect(repo.calls.deletedServices).toEqual(['fuel-levy-wisdom']);
  });
});

describe('putting back a built-in the list is missing', () => {
  it('puts back Out of area with its own code and behaviour', async () => {
    await repo.repository.deleteAdditionalService('out-of-area'); // a database seeded before it existed
    const restored = await settingsService.createAdditionalService(
      { label: 'Out of area', kind: 'fixed', value: '2.00', requiresApproval: false, code: 'out-of-area' },
      ADMIN,
    );
    expect(restored).toMatchObject({ code: 'out-of-area', canSwitchOff: true, deletable: false });
  });

  it('puts back contamination as the driver’s, always needing approval', async () => {
    await repo.repository.deleteAdditionalService('contamination');
    const restored = await settingsService.createAdditionalService(
      {
        label: 'Contamination charge',
        kind: 'fixed',
        value: '90.00',
        requiresApproval: false,
        code: 'contamination',
      },
      ADMIN,
    );
    expect(restored).toMatchObject({
      requiresApproval: true,
      approvalLocked: true,
      driverRaisable: true,
      addable: false,
    });
  });

  it('refuses a percentage for a built-in', async () => {
    await repo.repository.deleteAdditionalService('out-of-area');
    await expect(
      settingsService.createAdditionalService(
        { label: 'Out of area', kind: 'percentage', value: '2', requiresApproval: false, code: 'out-of-area' },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'kind' }] });
  });

  it('only takes a built-in code — never one a person made up', () => {
    const parsed = AdditionalServiceCreateSchema.safeParse({ ...skipHire, code: 'fuel-levy' });
    expect(parsed.success).toBe(false);
    expect(AdditionalServiceCreateSchema.safeParse({ ...skipHire, code: 'my-code' }).success).toBe(
      false,
    );
  });
});

describe('validation, as the API reads a request', () => {
  it.each([
    [{ ...skipHire, label: '   ' }, 'Give the charge a name — it prints on the invoice'],
    [{ ...skipHire, label: 'x'.repeat(81) }, 'Keep the name to 80 characters'],
    [{ ...skipHire, value: '-5' }, 'Enter an amount like 90.00, or a percentage like 7.5'],
    [{ ...skipHire, value: 'ten' }, 'Enter an amount like 90.00, or a percentage like 7.5'],
  ])('refuses %o with a message the office can act on', (body, message) => {
    const parsed = AdditionalServiceCreateSchema.safeParse(body);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe(message);
  });

  it('refuses a percentage above 100', async () => {
    await expect(
      settingsService.createAdditionalService(
        { ...skipHire, kind: 'percentage', value: '150' },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'value' }] });
  });
});

describe('who may change the list', () => {
  it.each(['office-staff', 'allocator', 'driver', 'customer-administrator'] as Role[])(
    'refuses %s on every write',
    async (role) => {
      const caller = {
        roles: [role],
        accountId: role.startsWith('customer-') ? 'a'.repeat(24) : null,
        name: 'Someone',
      };
      await expect(settingsService.createAdditionalService(skipHire, caller)).rejects.toMatchObject(
        { status: 403 },
      );
      await expect(
        settingsService.updateAdditionalService(
          'fuel-levy',
          { label: 'Fuel', value: '1.00', requiresApproval: false },
          caller,
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        settingsService.setAdditionalServiceActive('fuel-levy', { active: false }, caller),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        settingsService.deleteAdditionalService('fuel-levy', caller),
      ).rejects.toMatchObject({ status: 403 });
      expect(repo.calls.createdServices).toEqual([]);
      expect(repo.calls.switchedServices).toEqual([]);
    },
  );
});

describe('a rate card’s own prices', () => {
  it('keeps a switched-off type’s card price when the card is saved without it', async () => {
    const card = '6a0000000000000000000a01';
    await settingsService.setRateCardServicePrices(
      card,
      {
        prices: [
          { code: 'fuel-levy', value: '12.00' },
          { code: 'recycling-bags', value: '25.00' },
        ],
      },
      ADMIN,
    );
    await settingsService.setAdditionalServiceActive('fuel-levy', { active: false }, ADMIN);

    // The card's Charges tab no longer shows Fuel levy, so it saves without it.
    await settingsService.setRateCardServicePrices(
      card,
      { prices: [{ code: 'recycling-bags', value: '26.00' }] },
      ADMIN,
    );

    const fuel = await repo.repository.findAdditionalServiceForCard('fuel-levy', card);
    const bags = await repo.repository.findAdditionalServiceForCard('recycling-bags', card);
    expect(fuel?.value).toBe('12.00');
    expect(bags?.value).toBe('26.00');
  });
});
