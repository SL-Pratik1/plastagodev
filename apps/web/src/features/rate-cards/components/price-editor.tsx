import type { FreightItem, WeightChargeKind } from '@plastago/shared';
import { Button, Input, Select } from '@plastago/ui';
import { PlusIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import {
  sanitizeAmountInput,
  weightFigureOf,
  type ItemRateRow,
  type ZoneRateRow,
} from '@/features/settings/zone-rate-form';

/**
 * The price table you type into (20 Nov) — "Change prices" and "New rate card".
 *
 * Zones down the side; the service fee, the weight charge and each Single Rate
 * item across — one table instead of a block per zone. On a phone each zone is
 * a block. An item that needs its own price in a zone is added underneath, so
 * the common case (every item on its zone's price) stays a short table.
 */

const KIND_FIGURE: Record<WeightChargeKind, { label: string; placeholder: string }> = {
  'per-m2': { label: 'rate per m²', placeholder: 'e.g. 0.1600' },
  'per-kg': { label: 'rate per kg', placeholder: 'e.g. 0.1600' },
  fixed: { label: 'fixed weight charge', placeholder: 'e.g. 160.00' },
};

const HINT_STYLE = 'placeholder:font-sans placeholder:text-xs';

function figurePatch(kind: WeightChargeKind, typed: string): Partial<ZoneRateRow> {
  if (kind === 'fixed') return { fixedWeightCharge: typed };
  if (kind === 'per-kg') return { ratePerKg: typed };
  return { ratePerM2: typed };
}

export function PriceEditor({
  rows,
  onChange,
  labels,
  singleRateItems,
  multiRateItems,
  disabled = false,
}: {
  rows: readonly ZoneRateRow[];
  onChange: (rows: ZoneRateRow[]) => void;
  labels: ReadonlyMap<string, string>;
  /** The Single Rate items to price — the columns. */
  singleRateItems: readonly FreightItem[];
  /** The Multi Rate items that may be given their own price. */
  multiRateItems: readonly FreightItem[];
  disabled?: boolean;
}) {
  const setRow = (index: number, patch: Partial<ZoneRateRow>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const setItemRate = (index: number, itemId: string, next: ItemRateRow | null) => {
    const row = rows[index];
    if (!row) return;
    const itemRates = { ...row.itemRates };
    if (next === null) delete itemRates[itemId];
    else itemRates[itemId] = next;
    setRow(index, { itemRates });
  };
  const nameOf = (zoneId: string) => labels.get(zoneId) ?? 'Zone';

  const serviceInput = (row: ZoneRateRow, index: number) => (
    <Input
      value={row.serviceCharge}
      inputMode="decimal"
      placeholder="e.g. 220.00"
      className={`font-mono tabular-nums ${HINT_STYLE}`}
      disabled={disabled}
      aria-label={`Service fee in ${nameOf(row.zoneId)}`}
      onChange={(event) => {
        setRow(index, { serviceCharge: sanitizeAmountInput(event.target.value) });
      }}
    />
  );

  const weightInputs = (row: ZoneRateRow, index: number) => {
    const figure = KIND_FIGURE[row.weightChargeKind];
    return (
      <div className="flex gap-1.5">
        <Select
          value={row.weightChargeKind}
          className="w-24 shrink-0"
          disabled={disabled}
          aria-label={`How the weight charge is priced in ${nameOf(row.zoneId)}`}
          onChange={(event) => {
            setRow(index, { weightChargeKind: event.target.value as WeightChargeKind });
          }}
        >
          <option value="per-m2">Per m²</option>
          <option value="per-kg">Per kg</option>
          <option value="fixed">Fixed</option>
        </Select>
        <Input
          value={weightFigureOf(row)}
          inputMode="decimal"
          placeholder={figure.placeholder}
          className={`min-w-0 font-mono tabular-nums ${HINT_STYLE}`}
          disabled={disabled}
          aria-label={`${figure.label} in ${nameOf(row.zoneId)}`}
          onChange={(event) => {
            setRow(
              index,
              figurePatch(row.weightChargeKind, sanitizeAmountInput(event.target.value)),
            );
          }}
        />
      </div>
    );
  };

  const itemInput = (row: ZoneRateRow, index: number, item: FreightItem) => (
    <Input
      value={row.itemPrices[item.id] ?? ''}
      inputMode="decimal"
      placeholder="Not offered"
      className={`font-mono tabular-nums ${HINT_STYLE}`}
      disabled={disabled}
      aria-label={`${item.name} price in ${nameOf(row.zoneId)}`}
      onChange={(event) => {
        setRow(index, {
          itemPrices: { ...row.itemPrices, [item.id]: sanitizeAmountInput(event.target.value) },
        });
      }}
    />
  );

  return (
    <div className="space-y-5">
      <div className="hidden overflow-x-auto rounded-lg border border-border sm:block">
        <table className="w-full text-sm">
          <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Zone</th>
              <th className="px-3 py-2 font-medium">Service fee</th>
              <th className="px-3 py-2 font-medium">Weight charge</th>
              {singleRateItems.map((item) => (
                <th key={item.id} className="px-3 py-2 font-medium whitespace-nowrap">
                  {item.name}
                  {item.archived ? ' (off)' : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={row.zoneId} className="border-b border-border/60 align-top last:border-b-0">
                <td className="min-w-32 px-3 py-2.5 font-medium">{nameOf(row.zoneId)}</td>
                <td className="min-w-32 px-3 py-2">{serviceInput(row, index)}</td>
                <td className="min-w-60 px-3 py-2">{weightInputs(row, index)}</td>
                {singleRateItems.map((item) => (
                  <td key={item.id} className="min-w-28 px-3 py-2">
                    {itemInput(row, index, item)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-3 sm:hidden">
        {rows.map((row, index) => (
          <div key={row.zoneId} className="space-y-2 rounded-lg border border-border p-3">
            <p className="text-sm font-medium">{nameOf(row.zoneId)}</p>
            <label className="block text-xs text-muted-foreground">
              Service fee
              <div className="mt-1">{serviceInput(row, index)}</div>
            </label>
            <div className="text-xs text-muted-foreground">
              Weight charge
              <div className="mt-1">{weightInputs(row, index)}</div>
            </div>
            {singleRateItems.length > 0 && (
              <div className="grid grid-cols-2 gap-2">
                {singleRateItems.map((item) => (
                  <label key={item.id} className="text-xs text-muted-foreground">
                    {item.name}
                    <div className="mt-1">{itemInput(row, index, item)}</div>
                  </label>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {multiRateItems.length > 0 && (
        <OwnPrices
          rows={rows}
          labels={labels}
          items={multiRateItems}
          disabled={disabled}
          onSet={setItemRate}
        />
      )}

      <p className="text-xs text-muted-foreground">
        Rates keep up to four decimals (0.1625 stays 0.1625). An empty box under a Single Rate item
        means this card does not offer it in that zone. A fixed weight charge ignores the m².
      </p>
    </div>
  );
}

/** Multi Rate items with their own price in a zone — listed, added and removed. */
function OwnPrices({
  rows,
  labels,
  items,
  disabled,
  onSet,
}: {
  rows: readonly ZoneRateRow[];
  labels: ReadonlyMap<string, string>;
  items: readonly FreightItem[];
  disabled: boolean;
  onSet: (index: number, itemId: string, next: ItemRateRow | null) => void;
}) {
  const names = new Map(items.map((item) => [item.id, item.name]));
  const entries = rows.flatMap((row, index) =>
    Object.entries(row.itemRates)
      .filter(([, rate]) => rate.kind !== 'standard')
      .map(([itemId, rate]) => ({ index, row, itemId, rate })),
  );
  const [zoneId, setZoneId] = useState(rows[0]?.zoneId ?? '');
  const zoneIndex = rows.findIndex((row) => row.zoneId === zoneId);
  const zoneRow = rows[zoneIndex];
  const free = items.filter(
    (item) => !item.archived && (zoneRow?.itemRates[item.id]?.kind ?? 'standard') === 'standard',
  );
  const [itemId, setItemId] = useState('');
  const chosenItem = free.some((item) => item.id === itemId) ? itemId : (free[0]?.id ?? '');

  const add = () => {
    if (!zoneRow || chosenItem === '') return;
    // Starts from the zone's own figures — usually only one of them is different.
    onSet(zoneIndex, chosenItem, {
      kind: zoneRow.weightChargeKind,
      serviceCharge: zoneRow.serviceCharge,
      ratePerM2: zoneRow.ratePerM2,
      ratePerKg: zoneRow.ratePerKg,
      fixedWeightCharge: zoneRow.fixedWeightCharge,
    });
  };

  return (
    <section aria-label="Items with their own price" className="space-y-2">
      <div>
        <p className="text-sm font-medium">Items with their own price (optional)</p>
        <p className="text-xs text-muted-foreground">
          A Multi Rate item uses its zone&apos;s service fee and weight charge unless it is given
          its own here.
        </p>
      </div>

      {entries.length > 0 && (
        <ul className="space-y-2">
          {entries.map(({ index, row, itemId: id, rate }) => {
            const kind = rate.kind === 'standard' ? 'per-m2' : rate.kind;
            const label = `${names.get(id) ?? 'Item'} in ${labels.get(row.zoneId) ?? 'zone'}`;
            const figure = KIND_FIGURE[kind];
            return (
              <li
                key={`${row.zoneId}-${id}`}
                className="grid grid-cols-1 gap-2 rounded-lg bg-muted/40 p-2 sm:grid-cols-[minmax(0,1fr)_6rem_8rem_8rem_auto] sm:items-center"
              >
                <span className="text-sm">
                  <span className="font-medium">{names.get(id) ?? 'Item'}</span>
                  <span className="text-muted-foreground"> · {labels.get(row.zoneId)}</span>
                </span>
                <Select
                  value={kind}
                  disabled={disabled}
                  aria-label={`How ${label} is priced`}
                  onChange={(event) => {
                    onSet(index, id, { ...rate, kind: event.target.value as WeightChargeKind });
                  }}
                >
                  <option value="per-m2">Per m²</option>
                  <option value="per-kg">Per kg</option>
                  <option value="fixed">Fixed</option>
                </Select>
                <Input
                  value={rate.serviceCharge}
                  inputMode="decimal"
                  placeholder="Service fee"
                  className={`font-mono tabular-nums ${HINT_STYLE}`}
                  disabled={disabled}
                  aria-label={`Service fee for ${label}`}
                  onChange={(event) => {
                    onSet(index, id, {
                      ...rate,
                      serviceCharge: sanitizeAmountInput(event.target.value),
                    });
                  }}
                />
                <Input
                  value={weightFigureOf({ ...rate, kind })}
                  inputMode="decimal"
                  placeholder={figure.placeholder}
                  className={`font-mono tabular-nums ${HINT_STYLE}`}
                  disabled={disabled}
                  aria-label={`${figure.label} for ${label}`}
                  onChange={(event) => {
                    const typed = sanitizeAmountInput(event.target.value);
                    onSet(index, id, {
                      ...rate,
                      ...(kind === 'fixed'
                        ? { fixedWeightCharge: typed }
                        : kind === 'per-kg'
                          ? { ratePerKg: typed }
                          : { ratePerM2: typed }),
                    });
                  }}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => {
                    onSet(index, id, null);
                  }}
                >
                  <Trash2Icon aria-hidden />
                  <span className="sr-only">Remove the own price for {label}</span>
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed border-border p-2">
        <label className="text-xs text-muted-foreground">
          Zone
          <Select
            value={zoneId}
            className="mt-1 w-44"
            disabled={disabled}
            aria-label="Zone for an own price"
            onChange={(event) => {
              setZoneId(event.target.value);
            }}
          >
            {rows.map((row) => (
              <option key={row.zoneId} value={row.zoneId}>
                {labels.get(row.zoneId) ?? 'Zone'}
              </option>
            ))}
          </Select>
        </label>
        <label className="text-xs text-muted-foreground">
          Item
          <Select
            value={chosenItem}
            className="mt-1 w-56"
            disabled={disabled || free.length === 0}
            aria-label="Item for an own price"
            onChange={(event) => {
              setItemId(event.target.value);
            }}
          >
            {free.length === 0 ? (
              <option value="" disabled>
                Every item already has one here
              </option>
            ) : (
              free.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))
            )}
          </Select>
        </label>
        <Button variant="outline" size="sm" disabled={disabled || chosenItem === ''} onClick={add}>
          <PlusIcon aria-hidden />
          Give it its own price
        </Button>
      </div>
    </section>
  );
}
