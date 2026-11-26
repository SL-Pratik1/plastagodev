import type { RateCardSummary, WeightChargeKind, ZoneSummary } from '@plastago/shared';
import { Alert, Button, Dialog, Input, Select, Spinner, useToast } from '@plastago/ui';
import { CopyIcon } from 'lucide-react';
import { useState } from 'react';
import { useFreightItems } from '@/features/freight-items/queries';
import { useSetZonePrices } from '@/features/settings/queries';
import {
  rowFrom,
  sanitizeAmountInput,
  toZoneRateInput,
  weightFigureOf,
  type ZoneRateRow,
} from '@/features/settings/zone-rate-form';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';

/**
 * "Set prices" for a zone (20 Nov): the zone's price on every rate card that
 * has none for it, in one table — one row per card.
 *
 * It replaces the copy-and-adjust boxes that used to sit on "New zone": prices
 * belong on the rate cards, and here they are typed as prices rather than as
 * shifts on somebody else's. "Fill from" is the shortcut that kept: it copies
 * another zone's figures into the boxes, and nothing is filled unless asked.
 *
 * A row left empty is priced later. The server only fills where the zone has
 * no price, so nothing here can overwrite one.
 */

const AMOUNT = /^\d+(\.\d{1,4})?$/;

const FIGURE: Record<WeightChargeKind, { label: string; placeholder: string }> = {
  'per-m2': { label: 'rate per m²', placeholder: 'e.g. 0.1600' },
  'per-kg': { label: 'rate per kg', placeholder: 'e.g. 0.1600' },
  fixed: { label: 'fixed weight charge', placeholder: 'e.g. 160.00' },
};

function isBlank(row: ZoneRateRow): boolean {
  return (
    row.serviceCharge.trim() === '' &&
    weightFigureOf(row).trim() === '' &&
    Object.values(row.itemPrices).every((price) => price.trim() === '')
  );
}

/** The first thing wrong with one card's row, in words naming the card — or null. */
function rowProblem(
  card: RateCardSummary,
  row: ZoneRateRow,
  itemNames: ReadonlyMap<string, string>,
): string | null {
  const figure = FIGURE[row.weightChargeKind];
  if (row.serviceCharge.trim() === '') return `${card.label}: enter the service fee`;
  if (!AMOUNT.test(row.serviceCharge.trim()))
    return `${card.label}: the service fee is not a valid amount`;
  const weight = weightFigureOf(row).trim();
  if (weight === '') return `${card.label}: enter the ${figure.label}`;
  if (!AMOUNT.test(weight)) return `${card.label}: the ${figure.label} is not a valid amount`;
  for (const [itemId, typed] of Object.entries(row.itemPrices)) {
    if (typed.trim() !== '' && !AMOUNT.test(typed.trim())) {
      return `${card.label}: the ${itemNames.get(itemId) ?? 'item'} price is not a valid amount`;
    }
  }
  return null;
}

export function SetZonePricesDialog({
  zone,
  cards,
  zones,
  onClose,
}: {
  zone: ZoneSummary;
  /** The cards that still need a price for this zone. */
  cards: readonly RateCardSummary[];
  /** Every zone, for "Fill from". */
  zones: readonly ZoneSummary[];
  onClose: () => void;
}) {
  const toast = useToast();
  const save = useSetZonePrices();
  const { data: freightItems } = useFreightItems();

  // The Single Rate items on offer are the columns; a blank box is "not offered here".
  const singleRate = (freightItems ?? []).filter(
    (item) => item.pricing === 'set-price' && !item.archived,
  );
  const itemNames = new Map((freightItems ?? []).map((item) => [item.id, item.name]));
  const sources = zones.filter((other) => other.id !== zone.id && !other.archived);

  const [rows, setRows] = useState<Record<string, ZoneRateRow>>(() =>
    Object.fromEntries(cards.map((card) => [card.id, rowFrom(zone.id, undefined)])),
  );
  const [fillFrom, setFillFrom] = useState(sources[0]?.id ?? '');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const rowOf = (cardId: string) => rows[cardId] ?? rowFrom(zone.id, undefined);
  const setRow = (cardId: string, patch: Partial<ZoneRateRow>) => {
    setRows((current) => ({
      ...current,
      [cardId]: { ...(current[cardId] ?? rowFrom(zone.id, undefined)), ...patch },
    }));
  };

  /** C — copy another zone's figures in. Own item prices are not copied: they stay a choice. */
  const fill = () => {
    const source = sources.find((other) => other.id === fillFrom);
    if (!source) return;
    const offered = new Set(singleRate.map((item) => item.id));
    const missing: string[] = [];
    const next: Record<string, ZoneRateRow> = { ...rows };
    for (const card of cards) {
      const rate = card.zones.find((candidate) => candidate.zoneId === source.id);
      if (!rate) {
        missing.push(card.label);
        continue;
      }
      const copied = rowFrom(zone.id, rate);
      next[card.id] = {
        ...copied,
        itemPrices: Object.fromEntries(
          Object.entries(copied.itemPrices).filter(([itemId]) => offered.has(itemId)),
        ),
        itemRates: {},
      };
    }
    setRows(next);
    setError(null);
    setNote(
      missing.length === 0
        ? `Filled from ${source.label}. Change any box before saving.`
        : `Filled from ${source.label}. ${source.label} has no price on ${missing.join(', ')}, so ${missing.length === 1 ? 'that row was' : 'those rows were'} left empty.`,
    );
  };

  const submit = async () => {
    const chosen = cards.filter((card) => !isBlank(rowOf(card.id)));
    if (chosen.length === 0) {
      setError('Enter the prices for at least one rate card');
      return;
    }
    for (const card of chosen) {
      const problem = rowProblem(card, rowOf(card.id), itemNames);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setError(null);
    try {
      await save.mutateAsync({
        id: zone.id,
        prices: {
          cards: chosen.map((card) => ({
            rateCardId: card.id,
            rate: toZoneRateInput(rowOf(card.id)),
          })),
        },
      });
      const left = cards.length - chosen.length;
      toast.success(
        `${zone.label} priced on ${String(chosen.length)} rate card${chosen.length === 1 ? '' : 's'}`,
        left > 0
          ? `Still needed on ${String(left)} more.`
          : 'Every rate card has a price for it now.',
      );
      onClose();
    } catch (caught) {
      // The server names the card it refused; the generic text would not.
      const named = isServiceError(caught)
        ? (Object.values(caught.fieldErrors ?? {})[0] ?? null)
        : null;
      setError(named ?? describeError(caught).title);
    }
  };

  const serviceInput = (card: RateCardSummary, row: ZoneRateRow) => (
    <Input
      value={row.serviceCharge}
      inputMode="decimal"
      placeholder="e.g. 220.00"
      className="font-mono tabular-nums placeholder:font-sans placeholder:text-xs"
      aria-label={`Service fee on ${card.label}`}
      disabled={save.isPending}
      onChange={(event) => {
        setRow(card.id, { serviceCharge: sanitizeAmountInput(event.target.value) });
      }}
    />
  );

  const weightInputs = (card: RateCardSummary, row: ZoneRateRow) => {
    const figure = FIGURE[row.weightChargeKind];
    const value = weightFigureOf(row);
    return (
      <div className="flex gap-1.5">
        <Select
          value={row.weightChargeKind}
          className="w-24 shrink-0"
          aria-label={`How the weight charge is priced on ${card.label}`}
          disabled={save.isPending}
          onChange={(event) => {
            setRow(card.id, { weightChargeKind: event.target.value as WeightChargeKind });
          }}
        >
          <option value="per-m2">Per m²</option>
          <option value="per-kg">Per kg</option>
          <option value="fixed">Fixed</option>
        </Select>
        <Input
          value={value}
          inputMode="decimal"
          placeholder={figure.placeholder}
          className="min-w-0 font-mono tabular-nums placeholder:font-sans placeholder:text-xs"
          aria-label={`${figure.label} on ${card.label}`}
          disabled={save.isPending}
          onChange={(event) => {
            const typed = sanitizeAmountInput(event.target.value);
            setRow(
              card.id,
              row.weightChargeKind === 'fixed'
                ? { fixedWeightCharge: typed }
                : row.weightChargeKind === 'per-kg'
                  ? { ratePerKg: typed }
                  : { ratePerM2: typed },
            );
          }}
        />
      </div>
    );
  };

  const itemInput = (card: RateCardSummary, row: ZoneRateRow, itemId: string, name: string) => (
    <Input
      value={row.itemPrices[itemId] ?? ''}
      inputMode="decimal"
      placeholder="Not offered"
      className="font-mono tabular-nums placeholder:font-sans placeholder:text-xs"
      aria-label={`${name} price on ${card.label}`}
      disabled={save.isPending}
      onChange={(event) => {
        setRow(card.id, {
          itemPrices: { ...row.itemPrices, [itemId]: sanitizeAmountInput(event.target.value) },
        });
      }}
    />
  );

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      title={`Set prices — ${zone.label}`}
      description="This zone's price on each rate card. A row left empty can be priced later; nothing here changes a price a card already has."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={save.isPending}
            className="w-full sm:w-auto"
          >
            {save.isPending && <Spinner className="text-current" />}
            Save prices
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert variant="destructive" title={error} />}

        {sources.length > 0 && (
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed border-border p-3">
            <label className="min-w-0 flex-1 text-xs text-muted-foreground sm:flex-none">
              Start from another zone&apos;s prices (optional)
              <Select
                value={fillFrom}
                className="mt-1 sm:w-56"
                aria-label="Zone to fill the prices from"
                onChange={(event) => {
                  setFillFrom(event.target.value);
                }}
              >
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.label}
                  </option>
                ))}
              </Select>
            </label>
            <Button variant="outline" onClick={fill} disabled={save.isPending}>
              <CopyIcon aria-hidden />
              Fill
            </Button>
            {note && <p className="w-full text-xs text-muted-foreground">{note}</p>}
          </div>
        )}

        {/* A table from a small tablet up; one block per card on a phone. */}
        <div className="hidden overflow-x-auto rounded-lg border border-border sm:block">
          <table className="w-full text-sm">
            <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Rate card</th>
                <th className="px-3 py-2 font-medium">Service fee</th>
                <th className="px-3 py-2 font-medium">Weight charge</th>
                {singleRate.map((item) => (
                  <th key={item.id} className="px-3 py-2 font-medium whitespace-nowrap">
                    {item.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cards.map((card) => {
                const row = rowOf(card.id);
                return (
                  <tr key={card.id} className="border-b border-border/60 align-top last:border-b-0">
                    <td className="min-w-36 px-3 py-2.5">
                      <span className="block font-medium">{card.label}</span>
                      <span className="block text-xs text-muted-foreground">
                        {card.accountCount} customer{card.accountCount === 1 ? '' : 's'}
                      </span>
                    </td>
                    <td className="min-w-32 px-3 py-2">{serviceInput(card, row)}</td>
                    <td className="min-w-60 px-3 py-2">{weightInputs(card, row)}</td>
                    {singleRate.map((item) => (
                      <td key={item.id} className="min-w-28 px-3 py-2">
                        {itemInput(card, row, item.id, item.name)}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="space-y-3 sm:hidden">
          {cards.map((card) => {
            const row = rowOf(card.id);
            return (
              <div key={card.id} className="space-y-2 rounded-lg border border-border p-3">
                <p className="text-sm font-medium">{card.label}</p>
                <label className="block text-xs text-muted-foreground">
                  Service fee
                  <div className="mt-1">{serviceInput(card, row)}</div>
                </label>
                <div className="text-xs text-muted-foreground">
                  Weight charge
                  <div className="mt-1">{weightInputs(card, row)}</div>
                </div>
                {singleRate.length > 0 && (
                  <div className="grid grid-cols-2 gap-2">
                    {singleRate.map((item) => (
                      <label key={item.id} className="text-xs text-muted-foreground">
                        {item.name}
                        <div className="mt-1">{itemInput(card, row, item.id, item.name)}</div>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <p className="text-xs text-muted-foreground">
          Rates keep up to four decimals (0.1625 stays 0.1625). An empty box under a Single Rate
          item means that card does not offer it in this zone. An item&apos;s own price, if it needs
          one, is set later with Change prices.
        </p>
      </div>
    </Dialog>
  );
}
