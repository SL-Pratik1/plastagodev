import type { RateCardSummary, RateSchedule, Settings, ZoneSummary } from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  EmptyState,
  Menu,
  MenuItem,
  MenuSeparator,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
  useToast,
} from '@plastago/ui';
import {
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDollarSignIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useDeleteRateCard, useDeleteSchedule } from '@/features/settings/queries';
import { SetZonePricesDialog } from '@/features/zones/components/set-zone-prices-dialog';
import { cardsMissingZone } from '@/features/zones/zone-pricing';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import {
  currentSchedule,
  dayText,
  earlierSchedules,
  laterSchedules,
  singleRateColumns,
  zonesMissing,
} from '../rate-card-utils';
import { CardChargesPanel } from './card-charges-panel';
import { PriceTable } from './price-table';
import { ChangePricesDialog, NewRateCardDialog, RenameCardDialog } from './rate-card-dialogs';

/**
 * Settings → Pricing → Rate cards (20 Nov).
 *
 * A list of cards; choosing one opens it as its own page with three tabs —
 * its prices in one table, its own prices for additional charges, and its
 * price history. "Change prices" (what "New schedule" was) starts new prices
 * from a date; the old ones stay as history, so jobs already priced never move.
 *
 * The chosen card lives in the address (`?card=`), so a link to it works and
 * the back button returns to the list.
 */

type CardTab = 'prices' | 'charges' | 'history';

export function RateCardsSection({ pricing }: { pricing: Settings['pricing'] }) {
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(false);
  const today = todayInSydney();
  const zones = pricing.zones.filter((zone) => !zone.archived);
  const cardId = params.get('card');
  const open = pricing.rateCards.find((card) => card.id === cardId) ?? null;

  const choose = (id: string | null) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (id === null) next.delete('card');
      else next.set('card', id);
      return next;
    });
  };

  if (open) {
    return (
      <RateCardPage
        key={open.id}
        card={open}
        pricing={pricing}
        zones={zones}
        onBack={() => {
          choose(null);
        }}
      />
    );
  }

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <span>
          <CardTitle>Rate cards</CardTitle>
          <CardDescription>
            Each customer is on one rate card. Open a card to see or change its prices — new prices
            start from a date, and jobs already priced keep theirs.
          </CardDescription>
        </span>
        <Button
          size="sm"
          disabled={zones.length === 0}
          title={zones.length === 0 ? 'Add a zone first — prices are set per zone' : undefined}
          onClick={() => {
            setAdding(true);
          }}
        >
          <PlusIcon aria-hidden />
          New rate card
        </Button>
      </CardHeader>
      <CardContent>
        {pricing.rateCards.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border">
            <EmptyState
              icon={CircleDollarSignIcon}
              title="No rate cards yet"
              description="A rate card holds the prices a customer pays in each zone. Every customer needs one."
            />
          </div>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {pricing.rateCards.map((card) => (
              <CardListItem
                key={card.id}
                card={card}
                zones={zones}
                today={today}
                onOpen={() => {
                  choose(card.id);
                }}
              />
            ))}
          </ul>
        )}
      </CardContent>

      {adding && (
        <NewRateCardDialog
          zones={zones}
          items={pricing.freightItems}
          onClose={() => {
            setAdding(false);
          }}
          onCreated={(card) => {
            setAdding(false);
            choose(card.id);
          }}
        />
      )}
    </Card>
  );
}

/** What a card's line in the list says about it, most important first. */
function cardStatus(card: RateCardSummary, zones: readonly ZoneSummary[], today: string) {
  const current = currentSchedule(card, today);
  const later = laterSchedules(card, today);
  const missing = zonesMissing(card, zones, today);
  if (!current) {
    return {
      tone: 'warning' as const,
      text: later[0]
        ? `No prices in force today — they start ${dayText(later[0].effectiveFrom)}`
        : 'No prices in force today',
    };
  }
  if (missing.length > 0) {
    return {
      tone: 'warning' as const,
      text: `${missing.map((zone) => zone.label).join(', ')} ${missing.length === 1 ? 'needs' : 'need'} prices`,
    };
  }
  return {
    tone: 'ok' as const,
    text: later[0]
      ? `New prices from ${dayText(later[0].effectiveFrom)}`
      : `Prices from ${dayText(current.effectiveFrom)}`,
  };
}

function CardListItem({
  card,
  zones,
  today,
  onOpen,
}: {
  card: RateCardSummary;
  zones: readonly ZoneSummary[];
  today: string;
  onOpen: () => void;
}) {
  const status = cardStatus(card, zones, today);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="focus-ring flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left transition-colors hover:bg-muted/60"
      >
        <span className="min-w-0 flex-1 basis-48">
          <span className="block font-medium">{card.label}</span>
          {card.isDefault && (
            <span className="block text-xs text-muted-foreground">
              Default — a customer without a card uses this one
            </span>
          )}
        </span>
        <span className="text-sm text-muted-foreground sm:w-28">
          {card.accountCount} customer{card.accountCount === 1 ? '' : 's'}
        </span>
        <span
          className={
            status.tone === 'warning'
              ? 'inline-flex items-center gap-1.5 text-sm font-medium text-warning sm:w-80'
              : 'inline-flex items-center gap-1.5 text-sm text-muted-foreground sm:w-80'
          }
        >
          {status.tone === 'warning' ? (
            <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
          ) : (
            <CheckCircle2Icon aria-hidden className="size-4 shrink-0 text-success" />
          )}
          {status.text}
        </span>
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function RateCardPage({
  card,
  pricing,
  zones,
  onBack,
}: {
  card: RateCardSummary;
  pricing: Settings['pricing'];
  zones: readonly ZoneSummary[];
  onBack: () => void;
}) {
  const toast = useToast();
  const remove = useDeleteRateCard();
  const [tab, setTab] = useState<CardTab>('prices');
  const [dialog, setDialog] = useState<
    | { kind: 'change' }
    | { kind: 'rename' }
    | { kind: 'delete' }
    | { kind: 'zone-prices'; zone: ZoneSummary }
    | null
  >(null);
  const close = () => {
    setDialog(null);
  };

  const today = todayInSydney();
  const current = currentSchedule(card, today);
  const later = laterSchedules(card, today);
  const earlier = earlierSchedules(card, today);
  const itemNames = new Map(pricing.freightItems.map((item) => [item.id, item.name]));
  const columns = singleRateColumns(pricing.freightItems, card.schedules);
  const ownCharges = card.servicePrices.length;

  const submitDelete = async () => {
    try {
      await remove.mutateAsync(card.id);
      toast.success(`${card.label} deleted`);
      onBack();
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Card>
      <CardHeader className="space-y-3 border-b border-border">
        <button
          type="button"
          onClick={onBack}
          className="focus-ring -ml-1 inline-flex w-fit items-center gap-1 rounded text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeftIcon aria-hidden className="size-4" />
          All rate cards
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-lg">{card.label}</CardTitle>
              {card.isDefault && <Badge variant="secondary">Default</Badge>}
            </div>
            <CardDescription>
              {card.accountCount} customer{card.accountCount === 1 ? '' : 's'} on this card
              {current ? ` · prices in force since ${dayText(current.effectiveFrom)}` : ''}
            </CardDescription>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              disabled={zones.length === 0}
              onClick={() => {
                setDialog({ kind: 'change' });
              }}
            >
              <PencilIcon aria-hidden />
              Change prices
            </Button>
            <Menu
              align="end"
              triggerLabel={`More for ${card.label}`}
              triggerClassName="focus-ring grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              trigger={<MoreHorizontalIcon aria-hidden className="size-4" />}
              className="w-56"
            >
              <MenuItem
                icon={PencilIcon}
                onSelect={() => {
                  setDialog({ kind: 'rename' });
                }}
              >
                Rename
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                icon={Trash2Icon}
                tone="destructive"
                onSelect={() => {
                  setDialog({ kind: 'delete' });
                }}
              >
                Delete rate card
              </MenuItem>
            </Menu>
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-4">
        <Tabs
          value={tab}
          onValueChange={(next) => {
            setTab(next as CardTab);
          }}
        >
          <TabsList label={`${card.label} sections`}>
            <TabsTrigger value="prices">Prices</TabsTrigger>
            <TabsTrigger value="charges" badge={ownCharges || undefined}>
              Additional charges
            </TabsTrigger>
            <TabsTrigger value="history" badge={later.length + earlier.length || undefined}>
              Price history
            </TabsTrigger>
          </TabsList>

          <TabsPanel value="prices" className="space-y-3 pt-4">
            {later[0] && (
              <Alert
                variant="info"
                title={`New prices start on ${dayText(later[0].effectiveFrom)}`}
              >
                See them, or remove them before they start, under Price history.
              </Alert>
            )}
            {current ? (
              <PriceTable
                schedule={current}
                columns={columns}
                itemNames={itemNames}
                zones={zones}
                onSetPrices={(zone) => {
                  setDialog({ kind: 'zone-prices', zone });
                }}
              />
            ) : (
              <div className="rounded-lg border border-dashed border-border">
                <EmptyState
                  icon={CircleDollarSignIcon}
                  title="No prices in force today"
                  description={
                    later[0]
                      ? `This card's prices start on ${dayText(later[0].effectiveFrom)}. Until then its customers are priced on the default card.`
                      : 'Give it prices so its customers can be priced.'
                  }
                  action={
                    <Button
                      onClick={() => {
                        setDialog({ kind: 'change' });
                      }}
                    >
                      Set prices
                    </Button>
                  }
                />
              </div>
            )}
          </TabsPanel>

          <TabsPanel value="charges" className="pt-4">
            <CardChargesPanel card={card} services={pricing.additionalServices} />
          </TabsPanel>

          <TabsPanel value="history" className="space-y-6 pt-4">
            {current && (
              <HistoryBlock
                title={`Now — since ${dayText(current.effectiveFrom)}`}
                schedule={current}
                columns={columns}
                itemNames={itemNames}
              />
            )}
            {later.map((schedule) => (
              <HistoryBlock
                key={schedule.effectiveFrom}
                title={`Starting ${dayText(schedule.effectiveFrom)}`}
                note="Not started yet, so nothing has been priced on it — it can be removed."
                schedule={schedule}
                columns={columns}
                itemNames={itemNames}
                removableFrom={card.id}
              />
            ))}
            {earlier.map((schedule) => (
              <HistoryBlock
                key={schedule.effectiveFrom}
                title={`${dayText(schedule.effectiveFrom)} to ${schedule.effectiveTo ? dayText(schedule.effectiveTo) : 'today'}`}
                schedule={schedule}
                columns={columns}
                itemNames={itemNames}
                muted
              />
            ))}
            {card.schedules.length === 0 && (
              <p className="text-sm text-muted-foreground">No prices have been set yet.</p>
            )}
          </TabsPanel>
        </Tabs>
      </CardContent>

      {dialog?.kind === 'change' && (
        <ChangePricesDialog
          card={card}
          zones={zones}
          items={pricing.freightItems}
          onClose={close}
        />
      )}
      {dialog?.kind === 'rename' && <RenameCardDialog card={card} onClose={close} />}
      {dialog?.kind === 'zone-prices' && (
        <SetZonePricesDialog
          zone={dialog.zone}
          cards={cardsMissingZone(dialog.zone.id, pricing.rateCards, today)}
          zones={pricing.zones}
          onClose={close}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          open
          title={card.deletable ? `Delete ${card.label}?` : `${card.label} can't be deleted`}
          description={
            card.deletable
              ? 'Its prices go with it. Jobs already priced on this card keep the figures they were invoiced at.'
              : card.accountCount > 0
                ? `${String(card.accountCount)} customer${card.accountCount === 1 ? ' is' : 's are'} on it. Move ${card.accountCount === 1 ? 'them' : 'them'} to another card first.`
                : 'It is the default card, which customers without a card use.'
          }
          confirmLabel={card.deletable ? 'Delete rate card' : 'OK'}
          tone={card.deletable ? 'destructive' : 'default'}
          pending={remove.isPending}
          onCancel={close}
          onConfirm={() => {
            if (card.deletable) void submitDelete();
            else close();
          }}
        />
      )}
    </Card>
  );
}

/** One price list in the history, with Remove on a list that has not started. */
function HistoryBlock({
  title,
  note,
  schedule,
  columns,
  itemNames,
  removableFrom,
  muted = false,
}: {
  title: string;
  note?: string;
  schedule: RateSchedule;
  columns: Parameters<typeof PriceTable>[0]['columns'];
  itemNames: ReadonlyMap<string, string>;
  removableFrom?: string;
  muted?: boolean;
}) {
  const toast = useToast();
  const remove = useDeleteSchedule();
  const [confirming, setConfirming] = useState(false);

  const submit = async () => {
    if (removableFrom === undefined) return;
    try {
      await remove.mutateAsync({ id: removableFrom, effectiveFrom: schedule.effectiveFrom });
      setConfirming(false);
      toast.success('Those prices are removed', 'The prices before them carry on.');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <section className="space-y-2" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">{title}</h3>
          {note && <p className="text-xs text-muted-foreground">{note}</p>}
        </div>
        {removableFrom !== undefined && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setConfirming(true);
            }}
          >
            <Trash2Icon aria-hidden />
            Remove these prices
          </Button>
        )}
      </div>
      <PriceTable schedule={schedule} columns={columns} itemNames={itemNames} muted={muted} />
      <ConfirmDialog
        open={confirming}
        title={`Remove the prices starting ${dayText(schedule.effectiveFrom)}?`}
        description="They have not started, so nothing has been priced on them. The prices before them carry on."
        confirmLabel="Remove prices"
        tone="destructive"
        pending={remove.isPending}
        onCancel={() => {
          setConfirming(false);
        }}
        onConfirm={() => void submit()}
      />
    </section>
  );
}
