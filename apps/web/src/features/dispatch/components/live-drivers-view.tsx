import type { LiveDriverMap } from '@plastago/shared';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  EmptyState,
  ErrorState,
  Skeleton,
} from '@plastago/ui';
import { PhoneIcon, TruckIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useLiveDrivers } from '@/features/dispatch/queries';
import { describeError } from '@/lib/error-message';
import { formatDate, formatMobile, formatTime } from '@/lib/format';
import { GOOGLE_MAPS_ENABLED } from '@/lib/google-maps';
import {
  driverColours,
  formatAgo,
  initialsOf,
  STALE_COLOUR,
  type LiveMapDriver,
} from '@/features/dispatch/live-drivers';
import { LiveDriverGoogleMap, LiveDriverPlot } from './live-driver-map';

/**
 * The time on the SERVER's clock, ticking.
 *
 * Greying a driver out compares their last-seen time with "now". The browser's
 * own clock can be minutes out, so the answer's `serverTime` sets an offset and
 * this ticks every 10 seconds — a driver greys out on time even between reads.
 */
function useServerNow(data: LiveDriverMap | undefined, fetchedAt: number): number {
  const [local, setLocal] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setLocal(Date.now());
    }, 10_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const offset = data ? Date.parse(data.serverTime) - fetchedAt : 0;
  return Math.max(local, fetchedAt) + offset;
}

/**
 * Dispatch → Live drivers (25 Nov): where every driver is right now, the truck
 * they are in, when we last heard from them, and the way they came today.
 *
 * Phones share their position only while a run is started, so a driver who has
 * not started yet — or has finished — is listed with no position rather than
 * shown somewhere stale. Always TODAY, whatever date the other tabs are on.
 */
export function LiveDriversView() {
  const { data, error, isPending, refetch, dataUpdatedAt } = useLiveDrivers();
  const now = useServerNow(data, dataUpdatedAt);
  const [mapProblem, setMapProblem] = useState<string | null>(
    GOOGLE_MAPS_ENABLED ? null : 'No map key is configured',
  );
  const [focus, setFocus] = useState<{ driverId: string; nonce: number } | null>(null);

  if (error) {
    const described = describeError(error);
    return (
      <Card>
        <ErrorState
          title={described.title}
          description={described.detail}
          onRetry={() => void refetch()}
        />
      </Card>
    );
  }

  if (isPending) {
    return (
      <Card className="p-5">
        <Skeleton className="h-64 w-full" />
      </Card>
    );
  }

  const colours = driverColours(data.drivers);
  const staleAfterMs = data.staleAfterSeconds * 1000;
  const shown: LiveMapDriver[] = data.drivers.map((driver) => {
    const sinceSeen = driver.lastSeenAt ? now - Date.parse(driver.lastSeenAt) : null;
    return {
      driver,
      colour: colours.get(driver.driverId) ?? STALE_COLOUR,
      stale: sinceSeen === null || sinceSeen > staleAfterMs,
      lastSeenAgo: sinceSeen === null ? 'not today' : formatAgo(sinceSeen),
    };
  });
  const located = shown.filter(({ driver }) => driver.position !== null);
  const liveCount = located.filter(({ stale }) => !stale).length;

  return (
    <div className="space-y-4">
      {mapProblem === null ? (
        <Alert variant="info" title="Where the drivers are">
          A driver&apos;s phone shares its position every 30 seconds while they are on a started
          run, and never otherwise. A driver turns grey when nothing has come in for 5 minutes.
        </Alert>
      ) : (
        <Alert variant="warning" title="The map could not load">
          {mapProblem}. Showing the routes plotted without a map behind them — the positions are
          right, there are just no streets.
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
        <Card className="lg:col-span-3">
          <CardHeader>
            <CardTitle>Drivers today · {formatDate(data.date)}</CardTitle>
          </CardHeader>
          <CardContent>
            {located.length === 0 ? (
              <EmptyState
                icon={TruckIcon}
                title="No driver is sharing a location yet today"
                description="A driver appears here once they start driving to their first stop."
              />
            ) : mapProblem === null ? (
              <LiveDriverGoogleMap drivers={located} focus={focus} onUnavailable={setMapProblem} />
            ) : (
              <LiveDriverPlot drivers={located} />
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center justify-between gap-2">
              Drivers
              <Badge variant={liveCount > 0 ? 'success' : 'secondary'}>{liveCount} live</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            {shown.length === 0 ? (
              <p className="text-sm text-muted-foreground">No active drivers.</p>
            ) : (
              <ul className="divide-y divide-border" aria-label="Drivers">
                {shown.map(({ driver, colour, stale, lastSeenAgo }) => {
                  const hasPosition = driver.position !== null;
                  return (
                    <li
                      key={driver.driverId}
                      data-testid="live-driver"
                      data-state={!hasPosition ? 'none' : stale ? 'stale' : 'live'}
                      className={cn(
                        'flex items-start gap-3 py-3',
                        hasPosition && stale && 'opacity-70',
                      )}
                    >
                      <span
                        aria-hidden
                        className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-bold text-white"
                        style={{ background: hasPosition && !stale ? colour : STALE_COLOUR }}
                      >
                        {initialsOf(driver.driverName)}
                      </span>

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          {hasPosition ? (
                            <button
                              type="button"
                              className="focus-ring truncate rounded text-left text-sm font-medium text-primary underline-offset-4 hover:underline"
                              title="Show on the map"
                              onClick={() => {
                                setFocus({ driverId: driver.driverId, nonce: Date.now() });
                              }}
                            >
                              {driver.driverName}
                            </button>
                          ) : (
                            <span className="truncate text-sm font-medium">
                              {driver.driverName}
                            </span>
                          )}
                          {hasPosition && !stale && <Badge variant="success">Live</Badge>}
                          {hasPosition && stale && <Badge variant="secondary">No signal</Badge>}
                        </div>

                        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <TruckIcon aria-hidden className="size-3 shrink-0" />
                          {driver.vehicleLabel
                            ? `${driver.vehicleLabel}${driver.vehicleRego ? ` · ${driver.vehicleRego}` : ''}`
                            : 'No truck chosen today'}
                        </p>

                        <p className="text-xs text-muted-foreground">
                          {hasPosition && driver.lastSeenAt
                            ? `Last seen ${lastSeenAgo} · ${formatTime(driver.lastSeenAt)}${driver.runName ? ` · ${driver.runName}` : ''}`
                            : 'No location today'}
                        </p>
                      </div>

                      {driver.mobile && (
                        <a
                          href={`tel:${driver.mobile}`}
                          className="focus-ring flex shrink-0 items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground"
                          aria-label={`Call ${driver.driverName}`}
                        >
                          <PhoneIcon aria-hidden className="size-3" />
                          <span className="hidden sm:inline">{formatMobile(driver.mobile)}</span>
                        </a>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
