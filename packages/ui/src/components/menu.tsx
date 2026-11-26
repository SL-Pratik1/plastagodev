import type { LucideIcon } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { cn } from '../lib/utils.js';

/** The gap kept between an open menu and the edge of the screen. */
const VIEWPORT_GUTTER = 8;

export interface MenuProps {
  /** Content of the trigger button — Menu owns the `<button>` itself. */
  trigger: ReactNode;
  /** Required when the trigger has no readable text (an icon-only button). */
  triggerLabel?: string;
  triggerClassName?: string;
  align?: 'start' | 'end';
  children: ReactNode;
  className?: string;
  /**
   * Called each time the menu opens — for a menu whose items are live data
   * (the notification bell) to fetch them fresh at the moment they are looked at.
   */
  onOpen?: () => void;
}

/**
 * Dropdown menu — a list of ACTIONS.
 *
 * Not a form control: if the thing being chosen is a value that gets submitted
 * or filtered on, use `Select`, which gets the native picker on a phone. This is
 * for "Edit", "Resend invitation", "Sign out".
 *
 * Positioned with plain absolute layout rather than CSS anchor positioning,
 * which Firefox still does not support. The trade-off is that a menu near the
 * viewport edge does not auto-flip — hence `align="end"` on right-hand triggers.
 *
 * What it does do is stay on screen. On a phone a header's right-hand buttons
 * sit close together, so a 320px menu aligned to the edge of one that is not
 * the last button ran off the LEFT of a 360px screen. The menu is nudged back
 * inside before it paints — a shift of zero wherever it already fits, which on
 * a desktop is everywhere.
 */
export function Menu({
  trigger,
  triggerLabel,
  triggerClassName,
  align = 'start',
  children,
  className,
  onOpen,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  /** Every way the menu opens goes through here, so `onOpen` fires each time. */
  const openMenu = () => {
    setOpen(true);
    onOpen?.();
  };
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Light dismiss: pointerdown rather than click, so the menu closes before a
  // click on the element underneath resolves.
  //
  // Escape too, from anywhere. Opened by a click, focus stays on the trigger
  // (or, in Safari, on nothing), so `onMenuKeyDown` never saw the key and the
  // menu ignored it. That handler still runs first when focus IS inside and
  // marks the event handled, so the menu is not closed twice.
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Before paint, so a menu that would overflow never flashes off screen first.
  // Written straight to the element rather than kept in state: the menu is
  // mounted fresh on every open, so the shift cannot outlive the open it was
  // measured for. `translate`, not `transform`, so it does not fight the
  // slide-up animation, which owns `transform`.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;

    const { left, right, bottom } = menu.getBoundingClientRect();
    const limit = document.documentElement.clientWidth - VIEWPORT_GUTTER;
    const shift =
      left < VIEWPORT_GUTTER ? VIEWPORT_GUTTER - left : right > limit ? limit - right : 0;

    if (shift !== 0) menu.style.translate = `${String(shift)}px 0`;

    /*
     * And up, not down, where it would run off the bottom (23 Nov) — a row's ⋯
     * on the last line of a list opened below the screen and looked like it did
     * nothing. Only when there is more room above than below; everywhere else
     * it opens down as it always has.
     */
    const trigger = triggerRef.current?.getBoundingClientRect();
    const floor = window.innerHeight - VIEWPORT_GUTTER;
    if (trigger && bottom > floor && trigger.top > window.innerHeight - trigger.bottom) {
      menu.style.top = 'auto';
      menu.style.bottom = '100%';
      menu.style.marginTop = '0';
      menu.style.marginBottom = '0.25rem';
    }
  }, [open]);

  const items = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])',
      ) ?? [],
    );

  const focusItem = (index: number) => {
    const all = items();
    if (all.length === 0) return;
    const wrapped = ((index % all.length) + all.length) % all.length;
    all[wrapped]?.focus();
  };

  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openMenu();
      // Focus after the menu paints.
      requestAnimationFrame(() => {
        focusItem(0);
      });
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = items();
    const activeIndex = all.findIndex((item) => item === document.activeElement);

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusItem(activeIndex + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusItem(activeIndex - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusItem(0);
        break;
      case 'End':
        event.preventDefault();
        focusItem(all.length - 1);
        break;
      case 'Escape':
        event.preventDefault();
        close(true);
        break;
      case 'Tab':
        // Tabbing away from an open menu should close it, not leave it hanging.
        close(false);
        break;
      default:
        break;
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        onClick={() => {
          if (open) setOpen(false);
          else openMenu();
        }}
        onKeyDown={onTriggerKeyDown}
        className={cn('focus-ring', triggerClassName)}
      >
        {trigger}
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={triggerLabel}
          onKeyDown={onMenuKeyDown}
          onClick={() => {
            // Any item activation closes the menu; items own their own action.
            close(true);
          }}
          className={cn(
            // `max-w` so even a menu wider than a small phone fits once shifted.
            'absolute top-full z-50 mt-1 max-h-[60vh] max-w-[calc(100vw-1rem)] min-w-52 animate-slide-up overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg',
            align === 'end' ? 'right-0' : 'left-0',
            className,
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

export interface MenuItemProps {
  onSelect?: () => void;
  icon?: LucideIcon;
  disabled?: boolean;
  tone?: 'default' | 'destructive';
  children: ReactNode;
  className?: string;
}

export function MenuItem({
  onSelect,
  icon: Icon,
  disabled = false,
  tone = 'default',
  children,
  className,
}: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-disabled={disabled || undefined}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onSelect?.();
      }}
      className={cn(
        'focus-ring flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors',
        tone === 'destructive'
          ? 'text-destructive hover:bg-destructive/10'
          : 'hover:bg-accent hover:text-accent-foreground',
        disabled && 'pointer-events-none opacity-50',
        className,
      )}
    >
      {Icon && <Icon aria-hidden className="size-4 shrink-0" />}
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <p className="px-2.5 py-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </p>
  );
}

export function MenuSeparator() {
  return <div aria-hidden className="my-1 h-px bg-border" />;
}
