import { BUILT_IN_CHARGE_LABELS, PROTECTED_SERVICE_CODES, type Settings } from '@plastago/shared';
import { Button, cn } from '@plastago/ui';
import { CheckCircle2Icon, CircleIcon, TriangleAlertIcon } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { itemCoverage } from '@/features/freight-items/item-pricing';
import { UNBILLED_CHARGE_CODES } from '@/features/settings/unbilled-charges';
import { zoneHealth } from '@/features/zones/zone-pricing';
import { todayInSydney } from '@/lib/business-day';

/**
 * The setup box at the top of Settings → Pricing (20 Nov).
 *
 * What is in place, in one line, and what still needs doing — each with the
 * button that does it. Worked out from the settings already on screen, so it
 * costs no request. When nothing needs doing it is a single quiet line.
 */

interface Todo {
  key: string;
  text: string;
  action: string;
  to: Record<string, string>;
}

/** Lines shown before "Show all". */
const VISIBLE = 3;

export function PricingSetup({ pricing }: { pricing: Settings['pricing'] }) {
  const [params, setParams] = useSearchParams();
  const [showAll, setShowAll] = useState(false);
  const today = todayInSydney();

  const zones = pricing.zones.filter((zone) => !zone.archived);
  const suburbs = zones.reduce((sum, zone) => sum + zone.placeCount, 0);
  const items = pricing.freightItems.filter((item) => !item.archived).length;

  const todos: Todo[] = [];
  // From nothing (23 Nov): the first steps, in the order they have to be done.
  if (zones.length === 0) {
    todos.push({
      key: 'no-zones',
      text: 'No zones yet — add one first, then its suburbs and its prices',
      action: 'Add a zone',
      to: { section: 'zones' },
    });
  }
  if (pricing.rateCards.length === 0) {
    todos.push({
      key: 'no-cards',
      text: 'No rate cards yet — every customer needs one, and it holds the prices',
      action: 'Open rate cards',
      to: { section: 'cards' },
    });
  }
  // The charges the system and the drivers raise by name — they have to be on the list.
  const listed = new Set(pricing.additionalServices.map((service) => service.code));
  // Not the ones the server hides on purpose: they are on file, just never billed yet (24 Nov).
  const needed = PROTECTED_SERVICE_CODES.filter(
    (code) => !listed.has(code) && !UNBILLED_CHARGE_CODES.includes(code),
  );
  if (needed.length > 0) {
    const one = needed.length === 1;
    todos.push({
      key: 'needed-charges',
      text: `${shortList(needed.map((code) => BUILT_IN_CHARGE_LABELS[code]))} ${one ? "isn't" : "aren't"} on the list — drivers' reports and bag counts add ${one ? 'it' : 'them'} to jobs`,
      action: 'Add charges',
      to: { section: 'services' },
    });
  }
  /*
   * One line per PROBLEM, never one per zone (23 Nov): ten unpriced zones are
   * one line naming three of them "and 7 more", and its button opens the first.
   */
  const health = zones.map((zone) => ({
    zone,
    health: zoneHealth(zone, pricing.rateCards, today),
  }));
  const needPrices = health.filter((entry) => entry.health.missing.length > 0).map((e) => e.zone);
  const firstNeedPrices = needPrices[0];
  if (firstNeedPrices) {
    const one = needPrices.length === 1;
    todos.push({
      key: 'prices',
      text: `${shortList(needPrices.map((zone) => zone.label))} ${one ? 'has' : 'have'} no prices on some rate cards, so ${one ? "it can't" : "they can't"} be booked yet`,
      action: 'Set prices',
      to: { section: 'zones', zoneId: firstNeedPrices.id, action: 'prices' },
    });
  }
  const noSuburbs = health.filter((entry) => !entry.health.hasSuburbs).map((e) => e.zone);
  const firstNoSuburbs = noSuburbs[0];
  if (firstNoSuburbs) {
    const one = noSuburbs.length === 1;
    todos.push({
      key: 'suburbs',
      text: `${shortList(noSuburbs.map((zone) => zone.label))} ${one ? 'has' : 'have'} no suburbs, so nothing can be booked in ${one ? 'it' : 'them'}`,
      action: 'Add suburbs',
      to: { section: 'zones', zoneId: firstNoSuburbs.id, action: 'area' },
    });
  }
  const noArea = zones.filter((zone) => zone.pin === null);
  const firstNoArea = noArea[0];
  if (firstNoArea) {
    const one = noArea.length === 1;
    todos.push({
      key: 'area',
      text: `${shortList(noArea.map((zone) => zone.label))} ${one ? 'has' : 'have'} no area, so the out-of-area charge can't measure from ${one ? 'it' : 'them'}`,
      action: 'Set area',
      to: { section: 'zones', zoneId: firstNoArea.id, action: 'area' },
    });
  }
  // A Single Rate item no card prices cannot be booked anywhere (20 Nov).
  const unpriced = pricing.freightItems.filter((item) => {
    if (item.archived || item.pricing !== 'set-price') return false;
    const coverage = itemCoverage(item, pricing.rateCards, today);
    return coverage.total > 0 && coverage.count === 0;
  });
  if (unpriced.length > 0) {
    const names = unpriced.map((item) => item.name);
    todos.push({
      key: 'items',
      text: `${shortList(names)} ${names.length === 1 ? "isn't" : "aren't"} priced on any rate card, so ${names.length === 1 ? "it can't" : "they can't"} be booked`,
      action: 'Open rate cards',
      to: { section: 'cards' },
    });
  }
  const emptyCards = pricing.rateCards.filter((card) => card.zones.length === 0);
  if (emptyCards.length > 0) {
    todos.push({
      key: 'cards',
      text: `${shortList(emptyCards.map((card) => card.label))} ${emptyCards.length === 1 ? 'has' : 'have'} no prices in force today`,
      action: 'Open rate cards',
      to: { section: 'cards' },
    });
  }

  const go = (to: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const key of ['section', 'zoneId', 'action']) next.delete(key);
    next.set('tab', 'pricing');
    for (const [key, value] of Object.entries(to)) next.set(key, value);
    setParams(next);
  };

  const count = (n: number, word: string) => ({
    n,
    text: `${String(n)} ${word}${n === 1 ? '' : 's'}`,
  });
  const done = [
    count(zones.length, 'zone'),
    count(suburbs, 'suburb'),
    count(items, 'freight item'),
    count(pricing.additionalServices.length, 'additional charge'),
    count(pricing.rateCards.length, 'rate card'),
  ];

  return (
    <section
      aria-label="Pricing setup"
      className={cn(
        'rounded-xl border px-4 py-3',
        todos.length > 0 ? 'border-warning/40 bg-warning/5' : 'border-border bg-card',
      )}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <span className="font-medium">
          {todos.length === 0 ? 'Pricing is set up' : 'Pricing setup'}
        </span>
        {done.map((fact) => (
          <span key={fact.text} className="inline-flex items-center gap-1 text-muted-foreground">
            {/* A tick only for something that is actually there. */}
            {fact.n > 0 ? (
              <CheckCircle2Icon aria-hidden className="size-3.5 text-success" />
            ) : (
              <CircleIcon aria-hidden className="size-3.5" />
            )}
            {fact.text}
          </span>
        ))}
      </div>
      {todos.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {(showAll ? todos : todos.slice(0, VISIBLE)).map((todo) => (
            <li key={todo.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
              <span className="min-w-0 flex-1">{todo.text}</span>
              <Button
                variant="outline"
                size="sm"
                className="h-7"
                onClick={() => {
                  go(todo.to);
                }}
              >
                {todo.action}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {/* At most three lines until asked (23 Nov), so the box never pushes the page down. */}
      {todos.length > VISIBLE && (
        <button
          type="button"
          className="focus-ring mt-2 rounded text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
          aria-expanded={showAll}
          onClick={() => {
            setShowAll(!showAll);
          }}
        >
          {showAll ? 'Show less' : `Show all (${String(todos.length)})`}
        </button>
      )}
    </section>
  );
}

/** "A", "A and B", "A, B and C". */
function listOf(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
}

/** Like `listOf`, but never longer than three names: "A, B, C and 4 more". */
function shortList(names: readonly string[]): string {
  if (names.length <= 3) return listOf(names);
  return `${names.slice(0, 3).join(', ')} and ${String(names.length - 3)} more`;
}
