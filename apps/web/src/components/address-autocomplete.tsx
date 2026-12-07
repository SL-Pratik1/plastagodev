import type { AddressDetails, AddressSuggestion } from '@plastago/shared';
import { Input, Spinner, cn } from '@plastago/ui';
import { MapPinIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ADDRESS_MIN_CHARACTERS,
  useAddressLookup,
  useAddressSuggestions,
} from '@/features/lookups/queries';

/**
 * The street address box, with Google suggestions (Matt, 2 Nov: "Address Auto
 * Complete").
 *
 * ── A helper, never a gate ────────────────────────────────────────────────
 * Whatever is typed is still the value. A street in a new estate is often
 * younger than Google's data, and a lot number is not an address Google knows,
 * so refusing anything unsuggested would refuse exactly the bookings this
 * business takes most. Picking a suggestion only saves the typing — and picks
 * the serviced suburb for you, through `onPick`.
 *
 * ── Why it asks after a pause ─────────────────────────────────────────────
 * Every request can reach a billed API. Waiting for the typing to pause, and
 * for three characters, keeps it to a handful per address; one session id per
 * address means Google bills the lot as one lookup.
 *
 * With no address service configured the server says so once, and the box is
 * a plain text box for the rest of the visit.
 */
export interface AddressAutocompleteProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  /** A suggestion was picked and looked up. */
  onPick: (address: AddressDetails) => void;
  /** A suggestion was picked but could not be looked up. Optional: the booking forms keep the typing. */
  onPickFailed?: () => void;
  /**
   * A booking form (Matt, 7 Dec): an address in an unlisted NSW suburb adds
   * that suburb as out of area. Left off everywhere else, so looking an
   * address up to drop a zone pin never adds a suburb.
   */
  forBooking?: boolean;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

const PAUSE_MS = 250;

export function AddressAutocomplete({
  id,
  value,
  onChange,
  onBlur,
  onPick,
  onPickFailed,
  forBooking = false,
  name,
  placeholder,
  disabled,
  ...aria
}: AddressAutocompleteProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [term, setTerm] = useState(value);
  const [session, setSession] = useState(() => crypto.randomUUID());
  const listId = useId();
  const blurTimer = useRef<number | undefined>(undefined);

  // Only what was TYPED is searched: `open` is set by typing, never by a pick
  // or a form filling the box in, so neither of those asks Google anything.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setTerm(value);
    }, PAUSE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [value]);

  // `term === value`: only once the typing has paused, never for a stale word.
  const suggestionsQuery = useAddressSuggestions(term, session, open && term === value);
  const available = suggestionsQuery.data?.available !== false;
  const lookup = useAddressLookup();

  const ready = term.trim().length >= ADDRESS_MIN_CHARACTERS;
  const options: AddressSuggestion[] =
    open && available && ready ? (suggestionsQuery.data?.suggestions ?? []) : [];
  const showList = options.length > 0;

  const choose = (suggestion: AddressSuggestion) => {
    setOpen(false);
    // The first line straight away; the looked-up address replaces it a moment later.
    onChange(suggestion.mainText);
    lookup.mutate(
      { id: suggestion.id, session, forBooking },
      {
        onSuccess: (address) => {
          onPick(address);
        },
        // The booking forms have nothing to say: what was picked is already in
        // the box, as typed text. A caller that needs the lookup can listen.
        onError: () => {
          onPickFailed?.();
        },
      },
    );
    // The pick closes Google's session; the next address starts a new one.
    setSession(crypto.randomUUID());
  };

  return (
    <div className="relative">
      <div className="relative">
        <Input
          {...aria}
          id={id}
          name={name}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          autoComplete="off"
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList ? `${listId}-${String(activeIndex)}` : undefined}
          className={cn(lookup.isPending && 'pr-9')}
          onChange={(event) => {
            onChange(event.target.value);
            setActiveIndex(0);
            setOpen(true);
          }}
          onBlur={() => {
            // Deferred: a click on an option fires blur before it fires click,
            // and closing immediately would swallow the selection.
            blurTimer.current = window.setTimeout(() => {
              setOpen(false);
            }, 120);
            onBlur?.();
          }}
          onKeyDown={(event) => {
            if (!showList) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActiveIndex((current) => Math.min(current + 1, options.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIndex((current) => Math.max(current - 1, 0));
            } else if (event.key === 'Enter') {
              const picked = options[activeIndex];
              if (picked) {
                // A pick, not a submit of the half-typed form.
                event.preventDefault();
                choose(picked);
              }
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setOpen(false);
            }
          }}
        />
        {lookup.isPending && (
          <span className="absolute top-1/2 right-3 -translate-y-1/2">
            <Spinner label="Filling in the address" />
          </span>
        )}
      </div>

      {showList && (
        <div className="absolute z-20 mt-1 w-full rounded-md border border-border bg-card p-1 shadow-lg">
          <ul
            id={listId}
            role="listbox"
            aria-label="Address suggestions"
            className="max-h-64 overflow-y-auto"
          >
            {options.map((suggestion, index) => (
              <li
                key={suggestion.id}
                id={`${listId}-${String(index)}`}
                role="option"
                aria-selected={index === activeIndex}
                onMouseEnter={() => {
                  setActiveIndex(index);
                }}
                onMouseDown={() => {
                  // Mousedown, not click: blur fires first otherwise.
                  window.clearTimeout(blurTimer.current);
                }}
                onClick={() => {
                  choose(suggestion);
                }}
                className={cn(
                  'flex cursor-pointer items-start gap-2 rounded px-3 py-2 text-sm',
                  index === activeIndex ? 'bg-accent text-accent-foreground' : 'bg-transparent',
                )}
              >
                <MapPinIcon
                  aria-hidden
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0">
                  <span className="block truncate font-medium">{suggestion.mainText}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {suggestion.secondaryText}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {/* Google's terms: suggestions shown without a Google map carry its name. */}
          <p className="px-3 pt-1 pb-0.5 text-right text-[11px] text-muted-foreground">
            Suggestions by Google Maps
          </p>
        </div>
      )}
    </div>
  );
}
