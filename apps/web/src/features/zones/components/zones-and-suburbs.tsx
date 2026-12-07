import type { Place, RateCardSummary, ZoneSummary } from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  EmptyState,
  Input,
  Menu,
  MenuItem,
  MenuSeparator,
  Pagination,
  Skeleton,
  Spinner,
  cn,
  useToast,
} from '@plastago/ui';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDollarSignIcon,
  MapPinIcon,
  MapPinnedIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useArchiveZone, useReorderZones, useRestoreZone } from '@/features/settings/queries';
import { SuburbDialog } from '@/features/suburbs/components/suburb-dialog';
import { ZonePinDialog } from '@/features/suburbs/components/zone-pin-dialog';
import { useRemoveSuburb, useRestoreSuburb, useSuburbPage } from '@/features/suburbs/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { areaText, zoneHealth, type ZoneHealth } from '../zone-pricing';
import { SetZonePricesDialog } from './set-zone-prices-dialog';
import { EditZoneDialog, NewZoneDialog } from './zone-dialogs';

/**
 * Zones & suburbs — one screen (20 Nov).
 *
 * The zone list on the left, the chosen zone on the right: its area, whether
 * every rate card prices it, and its suburbs. They used to be two tabs, and a
 * zone's suburbs were added on one and listed on the other.
 *
 * The chosen zone lives in the address (`?zoneId=`), so a link to "the Central
 * Coast suburbs" still works, and so does the old Suburbs tab's link. On a
 * phone the list and the zone are two steps, with a Back link between them.
 */

/** Rows per page on a zone's suburbs (23 Nov). */
const PAGE_SIZES = [5, 10, 15, 20, 50] as const;

type Dialog =
  | { kind: 'new-zone' }
  | { kind: 'edit-zone'; zone: ZoneSummary }
  | { kind: 'area'; zone: ZoneSummary }
  | { kind: 'prices'; zone: ZoneSummary }
  | { kind: 'switch-off'; zone: ZoneSummary }
  | { kind: 'add-suburb'; zone: ZoneSummary }
  | { kind: 'edit-suburb'; place: Place }
  | null;

export function ZonesAndSuburbs({
  zones,
  rateCards,
}: {
  zones: readonly ZoneSummary[];
  rateCards: readonly RateCardSummary[];
}) {
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<Dialog>(null);
  const today = todayInSydney();

  const live = zones.filter((zone) => !zone.archived);
  const off = zones.filter((zone) => zone.archived);
  const chosenId = params.get('zoneId');
  const selected = zones.find((zone) => zone.id === chosenId) ?? live[0] ?? zones[0] ?? null;

  const health = useMemo(
    () => new Map(zones.map((zone) => [zone.id, zoneHealth(zone, rateCards, today)])),
    [zones, rateCards, today],
  );

  /*
   * "Set prices" / "Set area" from the setup box arrive as ?action=… — the
   * popup is read straight from the address, and closing it clears it.
   */
  const action = params.get('action');
  const fromLink: Dialog =
    !selected || selected.archived
      ? null
      : action === 'prices' && (health.get(selected.id)?.missing.length ?? 0) > 0
        ? { kind: 'prices', zone: selected }
        : action === 'area'
          ? { kind: 'area', zone: selected }
          : null;
  const shown = dialog ?? fromLink;

  const close = () => {
    setDialog(null);
    if (action !== null) {
      const next = new URLSearchParams(params);
      next.delete('action');
      setParams(next, { replace: true });
    }
  };

  const choose = (zoneId: string | null) => {
    const next = new URLSearchParams(params);
    if (zoneId === null) next.delete('zoneId');
    else next.set('zoneId', zoneId);
    setParams(next, { replace: zoneId === null });
  };

  if (zones.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={MapPinnedIcon}
          title="No zones yet"
          description="A zone is an area you charge by, such as Sydney. Add one, choose its suburbs, then set its prices."
          action={
            <Button
              onClick={() => {
                setDialog({ kind: 'new-zone' });
              }}
            >
              <PlusIcon aria-hidden />
              New zone
            </Button>
          }
        />
        {dialog?.kind === 'new-zone' && (
          <NewZoneDialog
            onClose={() => {
              setDialog(null);
            }}
            onCreated={(zone) => {
              choose(zone.id);
              setDialog({ kind: 'area', zone });
            }}
          />
        )}
      </Card>
    );
  }

  // On a phone the zone page shows only once one is chosen; the list otherwise.
  const zoneChosen = chosenId !== null && selected !== null;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[17rem_minmax(0,1fr)] lg:items-start">
      <Card className={cn('overflow-hidden', zoneChosen && 'hidden lg:block')}>
        <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 border-b border-border py-3">
          <CardTitle className="text-base">Zones</CardTitle>
          <Button
            size="sm"
            onClick={() => {
              setDialog({ kind: 'new-zone' });
            }}
          >
            <PlusIcon aria-hidden />
            New zone
          </Button>
        </CardHeader>
        <nav aria-label="Zones" className="p-1.5">
          <ul className="space-y-0.5">
            {live.map((zone) => (
              <ZoneListItem
                key={zone.id}
                zone={zone}
                health={health.get(zone.id)}
                active={selected?.id === zone.id}
                onChoose={() => {
                  choose(zone.id);
                }}
              />
            ))}
          </ul>
          {off.length > 0 && (
            <details className="group mt-1 border-t border-border pt-1">
              <summary className="focus-ring flex cursor-pointer list-none items-center gap-1 rounded-md px-2.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
                <ChevronRightIcon
                  aria-hidden
                  className="size-3.5 transition-transform group-open:rotate-90"
                />
                Switched off ({off.length})
              </summary>
              <ul className="space-y-0.5">
                {off.map((zone) => (
                  <ZoneListItem
                    key={zone.id}
                    zone={zone}
                    health={health.get(zone.id)}
                    active={selected?.id === zone.id}
                    onChoose={() => {
                      choose(zone.id);
                    }}
                  />
                ))}
              </ul>
            </details>
          )}
        </nav>
      </Card>

      {selected && (
        <div className={cn(!zoneChosen && 'hidden lg:block')}>
          <ZoneDetail
            key={selected.id}
            zone={selected}
            health={health.get(selected.id)}
            order={live.map((zone) => zone.id)}
            onBack={() => {
              choose(null);
            }}
            onOpen={setDialog}
          />
        </div>
      )}

      {shown?.kind === 'new-zone' && (
        <NewZoneDialog
          onClose={() => {
            close();
          }}
          onCreated={(zone) => {
            choose(zone.id);
            setDialog({ kind: 'area', zone });
          }}
        />
      )}
      {shown?.kind === 'edit-zone' && (
        <EditZoneDialog
          zone={shown.zone}
          onClose={() => {
            close();
          }}
        />
      )}
      {shown?.kind === 'area' && (
        <ZonePinDialog
          zone={zones.find((zone) => zone.id === shown.zone.id) ?? shown.zone}
          onClose={() => {
            close();
          }}
        />
      )}
      {shown?.kind === 'prices' && (
        <SetZonePricesDialog
          zone={shown.zone}
          cards={health.get(shown.zone.id)?.missing ?? []}
          zones={zones}
          onClose={() => {
            close();
          }}
        />
      )}
      {shown?.kind === 'switch-off' && (
        <SwitchOffZone
          zone={shown.zone}
          onClose={() => {
            close();
          }}
        />
      )}
      {(shown?.kind === 'add-suburb' || shown?.kind === 'edit-suburb') && (
        <SuburbDialog
          key={shown.kind === 'edit-suburb' ? shown.place.id : 'new'}
          open
          place={shown.kind === 'edit-suburb' ? shown.place : null}
          defaultZoneId={shown.kind === 'add-suburb' ? shown.zone.id : ''}
          onClose={() => {
            close();
          }}
        />
      )}
    </div>
  );
}

/** The one line that says what a zone still needs, most important first. */
function statusOf(zone: ZoneSummary, health: ZoneHealth | undefined) {
  if (zone.archived) return { tone: 'muted' as const, text: 'Switched off' };
  if (!health) return null;
  // No rate card has prices at all yet — nothing in this zone can be priced (23 Nov).
  if (health.total === 0) return { tone: 'warning' as const, text: 'No prices yet' };
  if (health.missing.length > 0) return { tone: 'warning' as const, text: 'Needs prices' };
  if (!health.hasSuburbs) return { tone: 'warning' as const, text: 'No suburbs' };
  if (!health.hasArea) return { tone: 'muted' as const, text: 'No area' };
  return { tone: 'success' as const, text: 'Ready' };
}

function ZoneListItem({
  zone,
  health,
  active,
  onChoose,
}: {
  zone: ZoneSummary;
  health: ZoneHealth | undefined;
  active: boolean;
  onChoose: () => void;
}) {
  const status = statusOf(zone, health);
  return (
    <li>
      <button
        type="button"
        onClick={onChoose}
        aria-current={active ? 'true' : undefined}
        className={cn(
          'focus-ring flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors',
          active ? 'bg-accent text-accent-foreground' : 'hover:bg-muted',
          zone.archived && 'opacity-70',
        )}
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{zone.label}</span>
          <span className="block text-xs text-muted-foreground">
            {zone.placeCount} suburb{zone.placeCount === 1 ? '' : 's'}
          </span>
        </span>
        {status && status.tone !== 'success' && (
          <span
            className={cn(
              'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
              status.tone === 'warning'
                ? 'bg-warning/15 text-warning'
                : 'bg-muted text-muted-foreground',
            )}
          >
            {status.text}
          </span>
        )}
        {status?.tone === 'success' && (
          <CheckCircle2Icon aria-label="Ready" className="size-4 shrink-0 text-success" />
        )}
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground lg:hidden" />
      </button>
    </li>
  );
}

function ZoneDetail({
  zone,
  health,
  order,
  onBack,
  onOpen,
}: {
  zone: ZoneSummary;
  health: ZoneHealth | undefined;
  order: readonly string[];
  onBack: () => void;
  onOpen: (dialog: Dialog) => void;
}) {
  const toast = useToast();
  const reorder = useReorderZones();
  const restore = useRestoreZone();
  const area = areaText(zone);
  const status = statusOf(zone, health);
  const position = order.indexOf(zone.id);

  const move = async (direction: -1 | 1) => {
    const next = [...order];
    const [moved] = next.splice(position, 1);
    if (moved === undefined) return;
    next.splice(position + direction, 0, moved);
    try {
      await reorder.mutateAsync(next);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const switchOn = async () => {
    try {
      await restore.mutateAsync(zone.id);
      toast.success(`${zone.label} is switched on`, 'It is offered on new bookings again.');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const missing = health?.missing ?? [];

  return (
    <Card>
      <CardHeader className="space-y-3 border-b border-border">
        <button
          type="button"
          onClick={onBack}
          className="focus-ring -ml-1 inline-flex items-center gap-1 rounded text-sm text-muted-foreground hover:text-foreground lg:hidden"
        >
          <ChevronLeftIcon aria-hidden className="size-4" />
          All zones
        </button>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <CardTitle className="truncate text-lg">{zone.label}</CardTitle>
            {status && (
              <Badge
                variant={
                  status.tone === 'success'
                    ? 'success'
                    : status.tone === 'warning'
                      ? 'warning'
                      : 'secondary'
                }
              >
                {status.text}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1">
            {!zone.archived && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onOpen({ kind: 'edit-zone', zone });
                }}
              >
                <PencilIcon aria-hidden />
                Edit
              </Button>
            )}
            <Menu
              align="end"
              triggerLabel={`More for ${zone.label}`}
              triggerClassName="focus-ring grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              trigger={<MoreHorizontalIcon aria-hidden className="size-4" />}
              className="w-56"
            >
              {zone.archived ? (
                <MenuItem icon={RotateCcwIcon} onSelect={() => void switchOn()}>
                  Switch on
                </MenuItem>
              ) : (
                <>
                  <MenuItem
                    icon={ArrowUpIcon}
                    disabled={position <= 0 || reorder.isPending}
                    onSelect={() => void move(-1)}
                  >
                    Move up the list
                  </MenuItem>
                  <MenuItem
                    icon={ArrowDownIcon}
                    disabled={position === -1 || position >= order.length - 1 || reorder.isPending}
                    onSelect={() => void move(1)}
                  >
                    Move down the list
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    icon={PowerIcon}
                    tone="destructive"
                    onSelect={() => {
                      onOpen({ kind: 'switch-off', zone });
                    }}
                  >
                    Switch off
                  </MenuItem>
                </>
              )}
            </Menu>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6 pt-5">
        {zone.archived && (
          <Alert variant="neutral" title="Switched off — not offered on new bookings">
            Jobs already booked in it keep their zone and their prices.
          </Alert>
        )}

        <dl className="divide-y divide-border rounded-lg border border-border">
          <Fact
            icon={MapPinIcon}
            label="Area"
            value={
              area ?? (
                <span className="text-muted-foreground">
                  Not set — the out-of-area charge measures from a zone&apos;s area
                </span>
              )
            }
            good={area !== null}
            action={
              zone.archived ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    onOpen({ kind: 'area', zone });
                  }}
                >
                  {area ? 'Change area' : 'Set area'}
                </Button>
              )
            }
          />
          <Fact
            icon={CircleDollarSignIcon}
            label="Prices"
            good={(health?.total ?? 0) > 0 && missing.length === 0}
            value={
              !health || health.total === 0 ? (
                <span className="text-muted-foreground">No rate card has prices yet</span>
              ) : missing.length === 0 ? (
                `On all ${String(health.total)} rate card${health.total === 1 ? '' : 's'}`
              ) : (
                <span>
                  <span className="font-medium text-warning">
                    Needed on {missing.length} of {health.total} rate card
                    {health.total === 1 ? '' : 's'}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {missing.map((card) => card.label).join(', ')} · nothing can be booked here
                    until it has prices
                  </span>
                </span>
              )
            }
            action={
              missing.length > 0 && !zone.archived ? (
                <Button
                  size="sm"
                  onClick={() => {
                    onOpen({ kind: 'prices', zone });
                  }}
                >
                  Set prices
                </Button>
              ) : null
            }
          />
          <Fact
            icon={CheckCircle2Icon}
            label="Used by"
            value={`${String(zone.jobCount)} job${zone.jobCount === 1 ? '' : 's'} · ${String(zone.accountCount)} customer${zone.accountCount === 1 ? '' : 's'} based here`}
          />
        </dl>

        <SuburbsPanel zone={zone} onOpen={onOpen} />
      </CardContent>
    </Card>
  );
}

function Fact({
  icon: Icon,
  label,
  value,
  action,
  good,
}: {
  icon: typeof MapPinIcon;
  label: string;
  value: ReactNode;
  action?: ReactNode;
  /** True = done, false = needs doing, absent = neither. */
  good?: boolean;
}) {
  return (
    <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2 px-3 py-2.5 sm:flex sm:items-center">
      <dt className="flex items-center gap-2 text-sm text-muted-foreground sm:w-24 sm:shrink-0">
        <Icon aria-hidden className="size-4" />
        {label}
      </dt>
      <dd className="flex min-w-0 items-start gap-2 text-sm sm:flex-1 sm:items-center">
        {good === true && <CheckCircle2Icon aria-hidden className="size-4 shrink-0 text-success" />}
        {good === false && (
          <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
        )}
        <span className="min-w-0">{value}</span>
      </dd>
      {action && <div className="col-start-2 sm:shrink-0">{action}</div>}
    </div>
  );
}

/** A zone's suburbs, 50 at a time, searched on the server. */
function SuburbsPanel({ zone, onOpen }: { zone: ZoneSummary; onOpen: (dialog: Dialog) => void }) {
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<'active' | 'off'>('active');
  const [page, setPage] = useState(1);
  // Starts on the smallest page (23 Nov) — five suburbs, then the rows picker for more.
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZES[0]);

  // Asks the server once typing pauses, not on every key.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQ(typed.trim());
      setPage(1);
    }, 300);
    return () => {
      window.clearTimeout(timer);
    };
  }, [typed]);

  const { data, isPending, isFetching, error, refetch } = useSuburbPage({
    zoneId: zone.id,
    q: q === '' ? undefined : q,
    status,
    page,
    pageSize,
  });

  const total = data?.meta.total ?? 0;
  const searching = q !== '';

  return (
    <section aria-labelledby={`suburbs-${zone.id}`} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`suburbs-${zone.id}`} className="text-base font-semibold">
          Suburbs{' '}
          <span className="font-normal text-muted-foreground">
            ({status === 'active' ? zone.placeCount : total})
          </span>
        </h3>
        {!zone.archived && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                onOpen({ kind: 'area', zone });
              }}
            >
              <MapPinnedIcon aria-hidden />
              Add from area
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                onOpen({ kind: 'add-suburb', zone });
              }}
            >
              <PlusIcon aria-hidden />
              Add one
            </Button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 sm:max-w-xs">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={typed}
            placeholder="Search suburb or postcode"
            aria-label={`Search the suburbs in ${zone.label}`}
            className="pl-8"
            onChange={(event) => {
              setTyped(event.target.value);
            }}
          />
        </div>
        <div
          role="group"
          aria-label="Which suburbs"
          className="inline-flex rounded-md border border-border p-0.5"
        >
          {(['active', 'off'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={status === value}
              onClick={() => {
                setStatus(value);
                setPage(1);
              }}
              className={cn(
                'focus-ring rounded px-2.5 py-1 text-xs font-medium transition-colors',
                status === value
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {value === 'active' ? 'In use' : 'Removed'}
            </button>
          ))}
        </div>
        {isFetching && !isPending && <Spinner label="Loading" />}
      </div>

      {error ? (
        <Alert variant="destructive" title={describeError(error).title}>
          <Button variant="link" size="sm" className="h-auto px-0" onClick={() => void refetch()}>
            Try again
          </Button>
        </Alert>
      ) : isPending ? (
        <Skeleton className="h-48" />
      ) : total === 0 ? (
        <div className="rounded-lg border border-dashed border-border">
          <EmptyState
            variant={searching ? 'search' : 'empty'}
            icon={MapPinnedIcon}
            title={
              searching
                ? 'No suburb matches that'
                : status === 'off'
                  ? 'No removed suburbs'
                  : 'No suburbs yet'
            }
            description={
              searching
                ? 'Check the spelling, or search by postcode.'
                : status === 'off'
                  ? 'A suburb taken off the list but kept for its old jobs shows here.'
                  : 'Add the suburbs inside an area — a centre and a distance — or one at a time.'
            }
          />
        </div>
      ) : (
        <>
          {/*
            Not `overflow-hidden` (23 Nov): a row's ⋯ menu opens below the row,
            and a clipping box hid it — on a one-row list, entirely. The header's
            corners are rounded on the cells instead.
          */}
          <div className="rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="border-b border-border text-left text-xs text-muted-foreground [&_th]:bg-muted/40 [&_th:first-child]:rounded-tl-lg [&_th:last-child]:rounded-tr-lg">
                <tr>
                  <th className="px-3 py-2 font-medium">Suburb</th>
                  <th className="hidden px-3 py-2 font-medium sm:table-cell">Map</th>
                  <th className="px-3 py-2 text-right font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.data.map((place) => (
                  <SuburbRow key={place.id} place={place} onOpen={onOpen} />
                ))}
              </tbody>
            </table>
            {/* Rows per page (23 Nov) — shown once there is more than the smallest page. */}
            {total > PAGE_SIZES[0] && (
              <Pagination
                page={page}
                pageSize={pageSize}
                total={total}
                onPageChange={setPage}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  setPage(1);
                }}
                pageSizeOptions={PAGE_SIZES}
                disabled={isFetching}
              />
            )}
          </div>
        </>
      )}
    </section>
  );
}

function SuburbRow({ place, onOpen }: { place: Place; onOpen: (dialog: Dialog) => void }) {
  const toast = useToast();
  const remove = useRemoveSuburb();
  const restore = useRestoreSuburb();
  const [confirming, setConfirming] = useState(false);

  const submitRemove = async () => {
    try {
      const kept = await remove.mutateAsync(place.id);
      setConfirming(false);
      // The server decides which happened, and says so.
      if (kept) {
        toast.success(
          `${place.suburb} removed from the list`,
          'Jobs were booked there, so it is kept for them under Removed.',
        );
      } else {
        toast.success(`${place.suburb} removed`);
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const submitRestore = async () => {
    try {
      await restore.mutateAsync(place.id);
      toast.success(`${place.suburb} is back on the list`);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <tr className="border-b border-border/60 last:border-b-0">
      <td className="px-3 py-2">
        <span className="font-medium">{place.suburb}</span>
        <span className="ml-2 text-xs text-muted-foreground">
          {place.state} {place.postcode}
        </span>
        {/* Matt, 7 Dec: the system added it from a booking; saving it clears the tag. */}
        {place.addedFromBooking && (
          <Badge
            variant="warning"
            className="ml-2"
            title="Added automatically when a booking’s address was outside our suburbs — check its zone, then save it to clear this tag."
          >
            Added from a booking
          </Badge>
        )}
      </td>
      <td className="hidden px-3 py-2 text-xs text-muted-foreground sm:table-cell">
        <span className="inline-flex items-center gap-1">
          <CheckCircle2Icon aria-hidden className="size-3.5 text-success" />
          On map
        </span>
      </td>
      <td className="px-3 py-1.5 text-right">
        {place.archived ? (
          <Button
            variant="outline"
            size="sm"
            disabled={restore.isPending}
            onClick={() => void submitRestore()}
          >
            {restore.isPending ? (
              <Spinner className="text-current" />
            ) : (
              <RotateCcwIcon aria-hidden />
            )}
            Put back
          </Button>
        ) : (
          <Menu
            align="end"
            triggerLabel={`More for ${place.suburb}`}
            triggerClassName="focus-ring inline-grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            trigger={<MoreHorizontalIcon aria-hidden className="size-4" />}
            className="w-48"
          >
            <MenuItem
              icon={PencilIcon}
              onSelect={() => {
                onOpen({ kind: 'edit-suburb', place });
              }}
            >
              Edit or move
            </MenuItem>
            <MenuItem
              icon={Trash2Icon}
              tone="destructive"
              onSelect={() => {
                setConfirming(true);
              }}
            >
              Remove
            </MenuItem>
          </Menu>
        )}
        <ConfirmDialog
          open={confirming}
          title={`Remove ${place.suburb}?`}
          description="It stops being offered on new bookings. If jobs were ever booked there it is kept for them under Removed, and can be put back; if not, it is deleted."
          confirmLabel="Remove suburb"
          tone="destructive"
          pending={remove.isPending}
          onCancel={() => {
            setConfirming(false);
          }}
          onConfirm={() => void submitRemove()}
        />
      </td>
    </tr>
  );
}

/** Switch a zone off — refused, with the reason, while suburbs or customers still use it. */
function SwitchOffZone({ zone, onClose }: { zone: ZoneSummary; onClose: () => void }) {
  const toast = useToast();
  const archive = useArchiveZone();
  const blocked = !zone.archivable;
  const reason =
    zone.placeCount > 0
      ? `${String(zone.placeCount)} suburb${zone.placeCount === 1 ? ' is' : 's are'} still in it. Move or remove ${zone.placeCount === 1 ? 'it' : 'them'} first.`
      : zone.accountCount > 0
        ? `${String(zone.accountCount)} customer${zone.accountCount === 1 ? ' is' : 's are'} based in it. Change their zone first.`
        : null;

  const submit = async () => {
    try {
      await archive.mutateAsync(zone.id);
      toast.success(`${zone.label} switched off`, 'Jobs already booked in it keep their prices.');
      onClose();
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <ConfirmDialog
      open
      title={blocked ? `${zone.label} can't be switched off yet` : `Switch off ${zone.label}?`}
      description={
        blocked
          ? (reason ?? 'It is still in use.')
          : 'It stops being offered on new bookings. Jobs already booked in it keep their zone and prices, and it can be switched back on.'
      }
      confirmLabel={blocked ? 'OK' : 'Switch off'}
      tone={blocked ? 'default' : 'destructive'}
      pending={archive.isPending}
      onCancel={onClose}
      onConfirm={() => {
        if (blocked) onClose();
        else void submit();
      }}
    />
  );
}
