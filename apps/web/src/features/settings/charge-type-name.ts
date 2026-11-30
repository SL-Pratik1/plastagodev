import { chargeTypeName } from '@plastago/shared';
import { useSettings } from './queries';

/**
 * What to call a charge TYPE on screen — the office's own name for it from
 * Settings → Pricing → Additional charges (27 Nov), else a built-in's
 * starting name.
 *
 * ⚠️ For one charge already raised, show `charge.description`: that is the
 * wording it was raised and invoiced with, and a later rename must not change it.
 */
export function useChargeTypeName(): (code: string) => string {
  const types = useSettings().data?.pricing.additionalServices;
  return (code) => chargeTypeName(code, types);
}
