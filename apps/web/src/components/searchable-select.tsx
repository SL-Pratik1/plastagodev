import { Input, cn } from '@plastago/ui';
import { CheckIcon, ChevronDownIcon, SearchIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

export interface SearchableSelectOption {
  value: string;
  label: string;
}

export interface SearchableSelectProps {
  id: string;
  /** The chosen option's value, or `''` for nothing chosen. */
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  options: readonly SearchableSelectOption[];
  name?: string;
  placeholder?: string;
  /** Said when nothing matches, before the typed words. */
  noMatchText?: string;
  disabled?: boolean;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

/** Enough to scroll through; past this the list asks for more letters instead. */
const MAX_SHOWN = 100;

/**
 * A dropdown you can type into (Matt, 16 Nov: "Customer dropdown needs to be
 * searchable by name or customer code").
 *
 * ── How it matches ────────────────────────────────────────────────────────
 * Every word typed must appear somewhere in the option's label, in any order
 * and any case. The customer list's label is "Name (CODE)", so "pwb" finds
 * the code and "west brook" finds the name.
 *
 * ── Why the box shows the choice, not what was typed ─────────────────────
 * The value is the chosen option, never free text. Leaving the box with half a
 * word typed puts the chosen customer's name back, so the form can never look
 * filled in while holding nothing — or something else.
 */
export function SearchableSelect({
  id,
  value,
  onChange,
  onBlur,
  options,
  name,
  placeholder = 'Type to search',
  noMatchText = 'Nothing matches',
  disabled,
  ...aria
}: SearchableSelectProps) {
  const listId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const blurTimer = useRef<number | undefined>(undefined);

  /** What is typed while searching; `null` when the box shows the choice. */
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const chosen = options.find((option) => option.value === value) ?? null;

  const matches = useMemo(() => {
    const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return options;
    return options.filter((option) => {
      const label = option.label.toLowerCase();
      return words.every((word) => label.includes(word));
    });
  }, [options, query]);
  const shown = matches.slice(0, MAX_SHOWN);

  // Keep the highlighted row in view while the arrow keys move it.
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${String(activeIndex)}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  useEffect(() => () => {
    window.clearTimeout(blurTimer.current);
  }, []);

  const close = () => {
    setOpen(false);
    setQuery(null);
  };

  const choose = (option: SearchableSelectOption) => {
    onChange(option.value);
    close();
  };

  const openList = () => {
    // Start on the current choice, so Enter without moving keeps it.
    const current = shown.findIndex((option) => option.value === value);
    setActiveIndex(current >= 0 ? current : 0);
    setOpen(true);
  };

  const optionId = (index: number) => `${listId}-option-${String(index)}`;

  return (
    <div className="relative">
      <SearchIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        {...aria}
        id={id}
        name={name}
        value={query ?? chosen?.label ?? ''}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && shown.length > 0 ? optionId(activeIndex) : undefined}
        className="pr-9 pl-9"
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
          setOpen(true);
        }}
        onFocus={(event) => {
          // Selected so typing replaces the shown name in one go.
          event.target.select();
          openList();
        }}
        onClick={() => {
          if (!open) openList();
        }}
        onBlur={() => {
          // Deferred: a click on an option fires blur before it fires click,
          // and closing at once would swallow the choice.
          blurTimer.current = window.setTimeout(() => {
            close();
            onBlur?.();
          }, 150);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (!open) {
              openList();
              return;
            }
            setActiveIndex((current) => Math.min(current + 1, shown.length - 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((current) => Math.max(current - 1, 0));
          } else if (event.key === 'Enter') {
            if (!open) return;
            // Never submits the form from inside the list.
            event.preventDefault();
            const picked = shown[activeIndex];
            if (picked) choose(picked);
          } else if (event.key === 'Escape') {
            if (open) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          } else if (event.key === 'Tab') {
            close();
          }
        }}
      />
      <ChevronDownIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground"
      />

      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          className="absolute z-30 mt-1 max-h-64 w-full overflow-y-auto rounded-md border border-border bg-card p-1 shadow-lg"
        >
          {shown.length === 0 ? (
            <li className="px-3 py-2 text-sm text-muted-foreground">
              {noMatchText}
              {query?.trim() ? ` “${query.trim()}”` : ''}
            </li>
          ) : (
            shown.map((option, index) => (
              <li
                key={option.value}
                id={optionId(index)}
                data-index={index}
                role="option"
                aria-selected={option.value === value}
                onMouseEnter={() => {
                  setActiveIndex(index);
                }}
                onMouseDown={(event) => {
                  // Keeps focus in the box, so blur never races the click.
                  event.preventDefault();
                }}
                onClick={() => {
                  choose(option);
                }}
                className={cn(
                  'flex cursor-pointer items-center justify-between gap-2 rounded px-3 py-2 text-sm',
                  index === activeIndex ? 'bg-accent text-accent-foreground' : 'bg-transparent',
                )}
              >
                <span className="min-w-0 truncate">{option.label}</span>
                {option.value === value && (
                  <CheckIcon aria-hidden className="size-4 shrink-0 text-primary" />
                )}
              </li>
            ))
          )}
          {matches.length > MAX_SHOWN && (
            <li className="px-3 py-2 text-xs text-muted-foreground">
              {String(matches.length - MAX_SHOWN)} more — keep typing to narrow the list.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
