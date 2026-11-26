import { PICKUP_VOLUME_MAX_CUSTOMERS } from '@plastago/shared';
import { Button, Checkbox, Input, Popover, PopoverContent, PopoverTrigger, cn } from '@plastago/ui';
import { ChevronDownIcon, SearchIcon } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { LookupOption } from '@/services/types';

export interface CustomerMultiPickerProps {
  options: readonly LookupOption[];
  /** The chosen account ids. Empty means every customer. */
  value: readonly string[];
  onChange: (ids: string[]) => void;
  /** The visible label beside the control, for screen readers. */
  labelId?: string;
  className?: string;
  /**
   * What the options are, for the words on the control. Customers by default;
   * the same picker narrows the report to freight items (Matt, 16 Nov).
   */
  noun?: { one: string; many: string };
  /** The most that can be ticked at once. */
  max?: number;
}

/**
 * One customer, several, or all of them (Matt, 2 Nov: *"filterable by
 * multiple customers"*).
 *
 * Looks and sits like the single-customer `Select` it replaces on the Pickup
 * volumes tab, and opens a searchable list of checkboxes. Nothing ticked means
 * every customer — the same meaning "All customers" has everywhere else — so
 * there is no separate "all" box to get out of step with the others.
 *
 * Real checkboxes in the tab order, labelled by the customer's name: the list
 * is used with a keyboard as often as a mouse when an office is building a
 * group report for a builder with six trading entities.
 */
export function CustomerMultiPicker({
  options,
  value,
  onChange,
  labelId,
  className,
  noun = { one: 'customer', many: 'customers' },
  max = PICKUP_VOLUME_MAX_CUSTOMERS,
}: CustomerMultiPickerProps) {
  const [search, setSearch] = useState('');
  const searchId = useId();

  /*
   * ⚠️ The ticks are held HERE, not read back from `value`.
   *
   * `value` comes from the address bar, and React Router applies a search-param
   * change as a transition — a beat later. Read straight from it, a box did not
   * tick when clicked, and two boxes ticked in quick succession lost the first:
   * the second click built its list from the old one. So the picker keeps its
   * own selection, reports every change, and follows `value` only when it
   * changes from outside (Reset, the back button, a shared link).
   */
  const [selection, setSelection] = useState<readonly string[]>(value);
  const [followed, setFollowed] = useState(value);
  if (value !== followed) {
    setFollowed(value);
    setSelection(value);
  }

  const chosen = useMemo(() => new Set(selection), [selection]);
  const atCap = chosen.size >= max;

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle === ''
      ? options
      : options.filter((option) => option.label.toLowerCase().includes(needle));
  }, [options, search]);

  const summary =
    chosen.size === 0
      ? `All ${noun.many}`
      : chosen.size === 1
        ? (options.find((option) => chosen.has(option.value))?.label ?? `1 ${noun.one}`)
        : `${String(chosen.size)} ${noun.many}`;

  const choose = (next: string[]) => {
    setSelection(next);
    onChange(next);
  };

  const toggle = (id: string) => {
    choose(chosen.has(id) ? selection.filter((v) => v !== id) : [...selection, id]);
  };

  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) setSearch('');
      }}
    >
      <PopoverTrigger
        aria-labelledby={labelId}
        className={cn(
          'flex h-9 w-full items-center justify-between gap-1.5 rounded-md border border-input bg-background py-1 pr-2.5 pl-3 text-sm text-foreground shadow-xs transition-colors',
          'hover:border-ring/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          'data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/30',
          className,
        )}
      >
        <span className="truncate">{summary}</span>
        <ChevronDownIcon className="size-4 shrink-0 opacity-60" aria-hidden />
      </PopoverTrigger>

      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] p-0">
        <div className="border-b border-border p-2">
          <label htmlFor={searchId} className="sr-only">
            Search {noun.many}
          </label>
          <div className="relative">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              id={searchId}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
              placeholder={`Search ${noun.many}`}
              className="pl-8"
              autoComplete="off"
            />
          </div>
        </div>

        <div role="group" aria-label={noun.many.charAt(0).toUpperCase() + noun.many.slice(1)} className="max-h-72 overflow-y-auto p-1">
          {shown.length === 0 ? (
            <p className="px-2 py-6 text-center text-sm text-muted-foreground">
              No {noun.one} matches “{search.trim()}”
            </p>
          ) : (
            shown.map((option) => {
              const checked = chosen.has(option.value);
              return (
                <label
                  key={option.value}
                  className={cn(
                    'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted',
                    !checked && atCap && 'cursor-not-allowed opacity-50',
                  )}
                >
                  <Checkbox
                    checked={checked}
                    disabled={!checked && atCap}
                    onChange={() => {
                      toggle(option.value);
                    }}
                  />
                  <span className="min-w-0 truncate">{option.label}</span>
                </label>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {chosen.size === 0
              ? `None ticked — every ${noun.one}`
              : atCap
                ? `${String(max)} is the most at once`
                : `${String(chosen.size)} ticked`}
          </p>
          <Button
            variant="ghost"
            size="sm"
            disabled={chosen.size === 0}
            onClick={() => {
              choose([]);
            }}
          >
            Clear
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
