import { useCallback, useEffect, useState } from 'react';
import type { FieldValues, UseFormReturn } from 'react-hook-form';

/**
 * Form text that survives a refresh.
 *
 * A driver half-way through a defect report who pulled to refresh, or an
 * office user whose tab reloaded, lost everything typed. Drafts live in
 * `sessionStorage` — this tab only, gone when it closes — and are cleared the
 * moment the form is sent. Storage being unavailable (private mode) just means
 * no draft, never a broken form.
 */
const PREFIX = 'plastago:draft:';

function read<T>(key: string): T | undefined {
  try {
    const raw = window.sessionStorage.getItem(PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown): void {
  try {
    window.sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the form still works, it just will not survive a refresh.
  }
}

/** Forget every draft whose key starts with `keyPrefix` — call once the form is sent. */
export function clearDrafts(keyPrefix: string): void {
  try {
    const storage = window.sessionStorage;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(PREFIX + keyPrefix)) storage.removeItem(key);
    }
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

/** `useState`, kept for this tab across a refresh. */
export function useDraftState<T>(key: string, initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => read<T>(key) ?? initial);
  const update = useCallback(
    (next: T) => {
      setValue(next);
      write(key, next);
    },
    [key],
  );
  return [value, update];
}

/**
 * The same for a React Hook Form form. Only plain text, number and on/off
 * values are kept — files and other objects cannot be restored from storage.
 */
export function useFormDraft<T extends FieldValues>(form: UseFormReturn<T>, key: string): void {
  useEffect(() => {
    const saved = read<Partial<T>>(key);
    if (saved) form.reset({ ...form.getValues(), ...saved });

    const subscription = form.watch((values) => {
      const plain = Object.fromEntries(
        Object.entries(values).filter(([, value]) =>
          ['string', 'number', 'boolean'].includes(typeof value),
        ),
      );
      write(key, plain);
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [form, key]);
}
