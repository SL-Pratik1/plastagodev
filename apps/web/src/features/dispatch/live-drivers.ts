import type { LiveDriver } from '@plastago/shared';

/**
 * The live driver map's colours and wording (25 Nov), apart from the
 * components so both the map and the list read them from one place.
 */

/**
 * One colour per driver, as hex — drawn by Google on its own tiles, where the
 * app's CSS variables do not reach. None of them is the job map's red or
 * amber, which mean "at risk" and "not on a run" over there.
 */
const DRIVER_COLOURS = [
  '#2563eb',
  '#7c3aed',
  '#0d9488',
  '#db2777',
  '#0891b2',
  '#4d7c0f',
  // Orange and amber rather than a second purple and pink (7 Dec): two drivers
  // on the map at once were drawn in near-identical purples.
  '#ea580c',
  '#a16207',
] as const;

/** A driver with nothing in for 5 minutes. */
export const STALE_COLOUR = '#9ca3af';

/** A driver as the map draws them. */
export interface LiveMapDriver {
  driver: LiveDriver;
  colour: string;
  stale: boolean;
  lastSeenAgo: string;
}

/**
 * Each driver's colour, keyed by id and assigned in id order — so a colour
 * stays with its driver when the list re-sorts by last seen.
 */
export function driverColours(drivers: readonly LiveDriver[]): Map<string, string> {
  const ids = drivers.map((driver) => driver.driverId).sort();
  return new Map(
    ids.map((id, index) => [id, DRIVER_COLOURS[index % DRIVER_COLOURS.length] ?? '#2563eb']),
  );
}

/** `JS` for Jordan Smith — what fits on a marker. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    words.length > 1 ? `${words[0]?.[0] ?? ''}${words.at(-1)?.[0] ?? ''}` : name.slice(0, 2);
  return letters.toUpperCase();
}

/**
 * `just now`, `3 min ago`, `1 h 20 min ago`.
 *
 * Whole minutes ELAPSED, rounded down: 4 min 45 s reads "4 min ago", so "5 min"
 * and the grey-out arrive together rather than a live driver reading "5 min".
 */
export function formatAgo(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)} h ago` : `${String(hours)} h ${String(rest)} min ago`;
}
