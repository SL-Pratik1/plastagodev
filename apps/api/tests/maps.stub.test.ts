import { describe, expect, it, vi } from 'vitest';

/**
 * `MAPS_PROVIDER=stub` — made-up addresses for developing the booking forms
 * without a billed key. Everything that is not an address answers as `off`.
 */
vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return { ...actual, env: { ...actual.env, MAPS_PROVIDER: 'stub' } };
});

const { getMapsProvider } = await import('../src/integrations/maps.js');

const SESSION = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';

describe('the stub maps provider', () => {
  const maps = getMapsProvider();

  it('suggests matching made-up addresses', async () => {
    expect(maps.name).toBe('stub');
    await expect(
      maps.suggestAddresses({ input: 'peter brock', sessionToken: SESSION }),
    ).resolves.toEqual([
      {
        id: 'stub-oran-park',
        mainText: '12 Peter Brock Drive',
        secondaryText: 'Oran Park NSW, Australia',
      },
    ]);
  });

  it('looks a suggestion up into its pieces, and nothing else', async () => {
    await expect(
      maps.lookUpAddress({ id: 'stub-austral', sessionToken: SESSION }),
    ).resolves.toEqual({
      addressLine: '3/41 Edmondson Avenue',
      suburb: 'Austral',
      postcode: '2179',
      state: 'NSW',
      latitude: -33.93,
      longitude: 150.809,
    });
    await expect(maps.lookUpAddress({ id: 'ChIJreal', sessionToken: SESSION })).resolves.toBeNull();
  });

  it('never geocodes or orders a run', async () => {
    await expect(
      maps.geocode({ addressLine: '1 A St', suburb: 'Austral', postcode: '2179', state: 'NSW' }),
    ).resolves.toBeNull();
    await expect(maps.optimiseStopOrder([])).resolves.toBeNull();
  });
});
