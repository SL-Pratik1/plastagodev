import type { FreightItem, RateSchedule, ZoneSummary } from '@plastago/shared';
import { Button, cn } from '@plastago/ui';
import { TriangleAlertIcon } from 'lucide-react';
import { formatMoney } from '@/lib/format';
import { weightChargeText } from '../rate-card-utils';

/**
 * One price list of a rate card, read-only (20 Nov): zones down the side; the
 * service fee, the weight charge and each Single Rate item across. A dash is
 * "not offered". Items with their own price in a zone are listed under it.
 *
 * With `zones`, every live zone gets a row — one the list has no price for says
 * so, with `onSetPrices` as the way to fix it. Without, it shows the list as
 * stored, which is what history wants.
 */
export function PriceTable({
  schedule,
  columns,
  itemNames,
  zones,
  onSetPrices,
  muted = false,
}: {
  schedule: RateSchedule;
  columns: readonly FreightItem[];
  itemNames: ReadonlyMap<string, string>;
  zones?: readonly ZoneSummary[];
  onSetPrices?: (zone: ZoneSummary) => void;
  muted?: boolean;
}) {
  const byZone = new Map(schedule.zones.map((rate) => [rate.zoneId, rate]));
  const rows: Array<{ zoneId: string; label: string; zone?: ZoneSummary }> = zones
    ? zones
        .filter((zone) => !zone.archived || byZone.has(zone.id))
        .map((zone) => ({ zoneId: zone.id, label: zone.label, zone }))
    : schedule.zones.map((rate) => ({ zoneId: rate.zoneId, label: rate.zoneLabel }));
  const own = schedule.zones.flatMap((rate) =>
    rate.itemRates.map((itemRate) => ({ zone: rate.zoneLabel, itemRate })),
  );
  const span = 3 + columns.length;

  return (
    <div className={cn('space-y-3', muted && 'opacity-75')}>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full min-w-[32rem] text-sm">
          <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                Zone
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Service fee
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Weight charge
              </th>
              {columns.map((item) => (
                <th
                  key={item.id}
                  scope="col"
                  className="px-3 py-2 text-right font-medium whitespace-nowrap"
                >
                  {item.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const rate = byZone.get(row.zoneId);
              if (!rate) {
                return (
                  <tr key={row.zoneId} className="border-b border-border/60 last:border-b-0">
                    <td className="px-3 py-2 font-medium">{row.label}</td>
                    <td colSpan={span - 1} className="px-3 py-1.5">
                      <span className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-warning">
                          <TriangleAlertIcon aria-hidden className="size-4" />
                          No prices yet — nothing can be booked here on this card
                        </span>
                        {onSetPrices && row.zone && (
                          <Button
                            size="sm"
                            onClick={() => {
                              if (row.zone) onSetPrices(row.zone);
                            }}
                          >
                            Set prices
                          </Button>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              }
              const prices = new Map(
                rate.itemPrices.map((price) => [price.freightItemId, price.price]),
              );
              return (
                <tr key={row.zoneId} className="border-b border-border/60 last:border-b-0">
                  <td className="px-3 py-2 font-medium">{row.label}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {formatMoney(rate.serviceCharge)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                    {weightChargeText(rate)}
                  </td>
                  {columns.map((item) => {
                    const price = prices.get(item.id);
                    return (
                      <td key={item.id} className="px-3 py-2 text-right tabular-nums">
                        {price !== undefined && Number(price) > 0 ? (
                          formatMoney(price)
                        ) : (
                          <span className="text-muted-foreground" aria-label="Not offered">
                            —
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="text-sm">
        <p className="font-medium">Items with their own price</p>
        {own.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            None — every Multi Rate item uses its zone&apos;s service fee and weight charge.
          </p>
        ) : (
          <ul className="mt-1 space-y-0.5 text-xs">
            {own.map(({ zone, itemRate }) => (
              <li key={`${zone}-${itemRate.freightItemId}`}>
                <span className="text-muted-foreground">{zone} ·</span>{' '}
                {itemNames.get(itemRate.freightItemId) ?? 'Unknown item'}:{' '}
                <span className="tabular-nums">
                  {formatMoney(itemRate.serviceCharge)} + {weightChargeText(itemRate)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
