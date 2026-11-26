import { LOCATION_PING_INTERVAL_SECONDS, runSharesLocation, type GeoFix } from '@plastago/shared';
import { useEffect, useState } from 'react';
import { todayInSydney } from '@/lib/business-day';
import { useServices } from '@/services/services-context';
import { useRunSheet } from './queries';

/**
 * What the phone is doing with its position:
 * - `off` — no started run, so nothing is sent (off duty, or not started yet);
 * - `sharing` — the last position reached the office;
 * - `waiting` — on a started run, but no position has gone yet;
 * - `blocked` — the driver (or the browser) refused location.
 */
export type LocationSharingState = 'off' | 'sharing' | 'waiting' | 'blocked';

/** Longer than a status change waits: nobody is standing at a button for this one. */
const FIX_TIMEOUT_MS = 15_000;

type FixResult = GeoFix | 'blocked' | null;

/**
 * One fix for a ping, or why not.
 *
 * Raced against a timer for the reason `currentPosition` is: with the
 * permission prompt unanswered, neither callback ever fires.
 */
function fixForPing(): Promise<FixResult> {
  if (!('geolocation' in navigator)) return Promise.resolve(null);

  const fix = new Promise<FixResult>((resolve) => {
    try {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          resolve({
            latitude: Number(position.coords.latitude.toFixed(6)),
            longitude: Number(position.coords.longitude.toFixed(6)),
            accuracyMetres: Math.round(position.coords.accuracy),
          });
        },
        (failure) => {
          resolve(failure.code === failure.PERMISSION_DENIED ? 'blocked' : null);
        },
        { enableHighAccuracy: true, timeout: FIX_TIMEOUT_MS, maximumAge: 15_000 },
      );
    } catch {
      resolve(null);
    }
  });

  const giveUp = new Promise<null>((resolve) => {
    window.setTimeout(() => {
      resolve(null);
    }, FIX_TIMEOUT_MS + 2_000);
  });

  return Promise.race([fix, giveUp]);
}

/**
 * Sends the phone's position to the office every 30 seconds — ONLY while one of
 * today's runs is started (25 Nov), and never otherwise.
 *
 * Started is read off the run sheet the screens already hold, queued work laid
 * over it, so "Start driving" switches sharing on at once and finishing the
 * last stop switches it off. The server checks the same rule and refuses a
 * position from a driver who is not on a started run.
 *
 * A ping that fails is dropped, not queued: a position from ten minutes ago is
 * not where the truck is, and the next ping replaces it.
 *
 * Mounted once, in the driver shell, so it runs whichever screen is open.
 */
export function useLocationSharing(): LocationSharingState {
  const { driverRun } = useServices();
  const { data } = useRunSheet(todayInSydney());
  const onStartedRun =
    data?.runs.some((run) => runSharesLocation(run.stops.map((stop) => stop.status))) ?? false;
  const [state, setState] = useState<Exclude<LocationSharingState, 'off'>>('waiting');

  useEffect(() => {
    if (!onStartedRun) return;
    let stopped = false;
    let sending = false;

    const send = async () => {
      // A slow fix must not stack a second request on top of the first.
      if (sending) return;
      sending = true;
      try {
        const fix = await fixForPing();
        if (stopped) return;
        if (fix === 'blocked') {
          setState('blocked');
          return;
        }
        if (!fix) return;
        await driverRun.sendLocation({ occurredAt: new Date().toISOString(), position: fix });
        if (!stopped) setState('sharing');
      } catch {
        // Dropped — no signal, or the start of the run still queued on this
        // phone (the server answers 409 until it lands). The next ping retries.
      } finally {
        sending = false;
      }
    };

    void send();
    const timer = window.setInterval(() => {
      void send();
    }, LOCATION_PING_INTERVAL_SECONDS * 1000);

    return () => {
      stopped = true;
      window.clearInterval(timer);
      setState('waiting');
    };
  }, [onStartedRun, driverRun]);

  return onStartedRun ? state : 'off';
}
