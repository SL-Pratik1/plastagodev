import { DEFAULT_RATE_CARD_SEED_KEY } from '@plastago/shared';

/**
 * TransVirtual's 8 customer rate cards → this system's rate cards, by the seed's
 * KEY for each (5 Nov: a card's id is a Mongo id now; the seed matches by label).
 *
 * ⚠️ These ids already exist. `packages/shared/src/schemas/party.ts`'s
 * `SEEDED_RATE_CARDS` was written FROM this same TransVirtual data —
 * `clarendon-domaine` and `wisdom` are literally the two TransVirtual-derived
 * per-customer cards ("Clarendon and Domaine", "Wisdom Properties Group Pty
 * Ltd"), and `tier-1`..`tier-4` correct TransVirtual's own "Teir" spelling.
 * Using anything other than these exact ids would create duplicate cards
 * alongside ones `seed-settings.ts` may already have installed.
 *
 * "Test Customer" is deliberately absent — see `test-row-filter.ts`.
 *
 * Confirmed against the live TransVirtual "Customer Transport Rates" listing
 * during the read-only audit (2026-09-22).
 */
export const RATE_CARD_ID_MAP: Record<string, { key: string; label: string }> = {
  'clarendon and domaine': { key: 'clarendon-domaine', label: 'Clarendon & Domaine' },
  'default customer rates (default)': { key: DEFAULT_RATE_CARD_SEED_KEY, label: 'Default Customer Rates' },
  'teir 1': { key: 'tier-1', label: 'Tier 1' },
  'teir 2': { key: 'tier-2', label: 'Tier 2' },
  'teir 3': { key: 'tier-3', label: 'Tier 3' },
  'teir 4': { key: 'tier-4', label: 'Tier 4' },
  'wisdom properties group pty ltd': { key: 'wisdom', label: 'Wisdom Properties Group' },
};

export function resolveRateCard(tvCardName: string): { key: string; label: string } | null {
  return RATE_CARD_ID_MAP[tvCardName.trim().toLowerCase()] ?? null;
}
