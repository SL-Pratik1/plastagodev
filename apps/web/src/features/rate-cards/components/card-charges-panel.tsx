import type { AdditionalServiceSetting, RateCardSummary } from '@plastago/shared';
import { Alert, Button, Input, Spinner, useToast } from '@plastago/ui';
import { useState } from 'react';
import { useSetRateCardServicePrices } from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';

/** The standard price as the list shows it — dollars, or a percentage of the job. */
function standardOf(service: AdditionalServiceSetting): string {
  return service.kind === 'fixed' ? formatMoney(service.value) : `${service.value}% of the job`;
}

/** Why a typed price cannot be saved, or null. The server holds the same rules. */
function priceProblem(raw: string, kind: 'fixed' | 'percentage'): string | null {
  if (raw.trim() === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(raw.trim())) {
    return kind === 'fixed' ? 'Dollars and cents, e.g. 150.00' : 'A number, e.g. 7.5';
  }
  if (kind === 'percentage' && Number(raw) > 100) return 'At most 100%';
  return null;
}

/**
 * A rate card's own price for each additional charge (Matt, 16 Nov:
 * "Additional Charges need to be on the rate card so they can be different
 * for different customers") — the card page's Additional charges tab.
 *
 * Blank is the standard price; a figure is this card's own. Saved as a whole
 * list, so a half-typed change never prices a job. Takes effect for charges
 * raised from now on — a charge already on a job keeps what it was raised at.
 */
export function CardChargesPanel({
  card,
  services: allServices,
}: {
  card: RateCardSummary;
  services: readonly AdditionalServiceSetting[];
}) {
  /*
   * Switched-off charges are not offered (27 Nov). Their own price on this card
   * is not lost: the server keeps it when the list it is sent leaves them out.
   */
  const services = allServices.filter((service) => service.active);
  const toast = useToast();
  const save = useSetRateCardServicePrices();

  const saved = Object.fromEntries(card.servicePrices.map((price) => [price.code, price.value]));
  const [values, setValues] = useState<Record<string, string>>(saved);
  const [error, setError] = useState<string | null>(null);

  const changed = services.some(
    (service) => (values[service.code] ?? '').trim() !== (saved[service.code] ?? ''),
  );
  const problems = new Map(
    services
      .map((service) => [service.code, priceProblem(values[service.code] ?? '', service.kind)])
      .filter((entry): entry is [string, string] => entry[1] !== null),
  );

  const submit = async () => {
    if (problems.size > 0) {
      setError('Check the prices marked below');
      return;
    }
    try {
      await save.mutateAsync({
        id: card.id,
        prices: services.map((service) => {
          const raw = (values[service.code] ?? '').trim();
          return { code: service.code, value: raw === '' ? null : raw };
        }),
      });
      setError(null);
      toast.success(
        `Charges saved for ${card.label}`,
        'Charges raised from now on use these prices. Blank ones use the standard price.',
      );
    } catch (caught) {
      const described = describeError(caught);
      setError(
        isServiceError(caught) && Object.keys(caught.fieldErrors ?? {}).length > 0
          ? (Object.values(caught.fieldErrors ?? {})[0] ?? described.title)
          : (described.detail ?? described.title),
      );
    }
  };

  if (services.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        There are no additional charges yet. Add them under Settings → Pricing → Additional charges.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        This card&apos;s own price for each charge. Leave a box empty to use the standard price.
      </p>
      {error && <Alert variant="destructive" title={error} />}
      <div className="overflow-hidden rounded-lg border border-border">
        <table className="w-full text-sm">
          <caption className="sr-only">Additional charges on {card.label}</caption>
          <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                Charge
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Standard price
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                This card
              </th>
            </tr>
          </thead>
          <tbody>
            {services.map((service) => {
              const problem = problems.get(service.code);
              const inputId = `card-charge-${service.code}`;
              return (
                <tr key={service.code} className="border-b border-border/60 last:border-b-0">
                  <td className="px-3 py-2">
                    <label htmlFor={inputId} className="font-medium">
                      {service.label}
                    </label>
                    {saved[service.code] !== undefined && (
                      <span className="block text-xs text-muted-foreground">Own price set</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right text-muted-foreground tabular-nums">
                    {standardOf(service)}
                  </td>
                  <td className="px-3 py-1.5">
                    <Input
                      id={inputId}
                      inputMode="decimal"
                      className="ml-auto w-28 text-right tabular-nums placeholder:text-xs"
                      placeholder="Standard"
                      value={values[service.code] ?? ''}
                      aria-invalid={problem ? true : undefined}
                      aria-describedby={problem ? `${inputId}-error` : undefined}
                      onChange={(event) => {
                        setValues((current) => ({
                          ...current,
                          [service.code]: event.target.value,
                        }));
                        setError(null);
                      }}
                    />
                    {problem && (
                      <span
                        id={`${inputId}-error`}
                        className="mt-1 block text-right text-xs text-destructive"
                      >
                        {problem}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex justify-end">
        <Button onClick={() => void submit()} disabled={!changed || save.isPending}>
          {save.isPending && <Spinner className="text-current" />}
          Save charges
        </Button>
      </div>
    </div>
  );
}
