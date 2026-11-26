import type { FreightItem, RateCardSummary, ZoneSummary } from '@plastago/shared';
import { Alert, Button, DatePicker, Dialog, Field, Input, Spinner, useToast } from '@plastago/ui';
import { useState } from 'react';
import {
  useCreateRateCard,
  useIssueSchedule,
  useRenameRateCard,
} from '@/features/settings/queries';
import {
  rowFrom,
  toZoneRateInput,
  zoneRateErrors,
  type ZoneRateRow,
} from '@/features/settings/zone-rate-form';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';
import { dayText, singleRateColumns } from '../rate-card-utils';
import { PriceEditor } from './price-editor';

/** The Multi Rate items an own price can be given to — plus any switched-off one that has one. */
function multiRateOf(items: readonly FreightItem[], rows: readonly ZoneRateRow[]): FreightItem[] {
  const own = new Set(
    rows.flatMap((row) =>
      Object.entries(row.itemRates)
        .filter(([, rate]) => rate.kind !== 'standard')
        .map(([id]) => id),
    ),
  );
  return items.filter(
    (item) => item.pricing === 'plasterboard-rate' && (!item.archived || own.has(item.id)),
  );
}

/** The server's own reason where it named a field; the plain title otherwise. */
function reasonOf(caught: unknown): string {
  const named = isServiceError(caught)
    ? (Object.values(caught.fieldErrors ?? {})[0] ?? null)
    : null;
  const described = describeError(caught);
  return named ?? (described.detail ? `${described.title}. ${described.detail}` : described.title);
}

/**
 * Change prices (20 Nov) — what "New schedule" was. Opens on today's prices so
 * only what changes is typed; the new prices start on the chosen date and the
 * old ones end the day before. Jobs already priced keep theirs.
 */
export function ChangePricesDialog({
  card,
  zones,
  items,
  onClose,
}: {
  card: RateCardSummary;
  /** Live zones, in display order. Every one needs a price. */
  zones: readonly ZoneSummary[];
  items: readonly FreightItem[];
  onClose: () => void;
}) {
  const toast = useToast();
  const issue = useIssueSchedule();
  const labels = new Map(zones.map((zone) => [zone.id, zone.label]));
  const itemNames = new Map(items.map((item) => [item.id, item.name]));

  const [effectiveFrom, setEffectiveFrom] = useState(todayInSydney);
  const [rows, setRows] = useState<ZoneRateRow[]>(() =>
    zones.map((zone) =>
      rowFrom(
        zone.id,
        card.zones.find((rate) => rate.zoneId === zone.id),
      ),
    ),
  );
  const [error, setError] = useState<string | null>(null);
  const missing = zones.filter((zone) => !card.zones.some((rate) => rate.zoneId === zone.id));

  const submit = async () => {
    const problem = zoneRateErrors(rows, labels, itemNames);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    try {
      await issue.mutateAsync({
        id: card.id,
        schedule: { effectiveFrom, zones: rows.map(toZoneRateInput) },
      });
      toast.success(
        `New prices for ${card.label}`,
        `They start on ${dayText(effectiveFrom)}. Jobs already priced keep theirs.`,
      );
      onClose();
    } catch (caught) {
      setError(reasonOf(caught));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      title={`Change prices — ${card.label}`}
      description="Filled in with today's prices: change only what is changing. Jobs before the start date keep today's prices."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={issue.isPending}
            className="w-full sm:w-auto"
          >
            {issue.isPending && <Spinner className="text-current" />}
            Save new prices
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert variant="destructive" title={error} />}
        <Field
          id="change-from"
          label="New prices start on"
          required
          hint="A job on or after this date is priced on the new prices."
        >
          {(aria) => (
            <DatePicker
              {...aria}
              value={effectiveFrom}
              className="sm:w-56"
              onChange={(event) => {
                setEffectiveFrom(event.target.value);
              }}
            />
          )}
        </Field>
        {missing.length > 0 && (
          <Alert
            variant="warning"
            title={`Every zone needs a price — ${missing.map((zone) => zone.label).join(', ')} ${missing.length === 1 ? 'has' : 'have'} none on this card yet`}
          />
        )}
        <PriceEditor
          rows={rows}
          onChange={setRows}
          labels={labels}
          singleRateItems={singleRateColumns(items, card.schedules)}
          multiRateItems={multiRateOf(items, rows)}
          disabled={issue.isPending}
        />
      </div>
    </Dialog>
  );
}

/** A new rate card: its name, when its prices start, and a price in every zone. */
export function NewRateCardDialog({
  zones,
  items,
  onClose,
  onCreated,
}: {
  zones: readonly ZoneSummary[];
  items: readonly FreightItem[];
  onClose: () => void;
  onCreated: (card: RateCardSummary) => void;
}) {
  const toast = useToast();
  const create = useCreateRateCard();
  const labels = new Map(zones.map((zone) => [zone.id, zone.label]));
  const itemNames = new Map(items.map((item) => [item.id, item.name]));

  const [label, setLabel] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(todayInSydney);
  const [rows, setRows] = useState<ZoneRateRow[]>(() =>
    zones.map((zone) => rowFrom(zone.id, undefined)),
  );
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (label.trim() === '') {
      setError('Name the rate card — it is how you pick it on a customer');
      return;
    }
    const problem = zoneRateErrors(rows, labels, itemNames);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    try {
      const card = await create.mutateAsync({
        label: label.trim(),
        effectiveFrom,
        zones: rows.map(toZoneRateInput),
      });
      toast.success(`${card.label} created`, 'Put customers on it from their page.');
      onCreated(card);
    } catch (caught) {
      setError(reasonOf(caught));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      title="New rate card"
      description="A set of prices one or more customers pay. Every zone needs a price."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={create.isPending}
            className="w-full sm:w-auto"
          >
            {create.isPending && <Spinner className="text-current" />}
            Create rate card
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert variant="destructive" title={error} />}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id="rc-name" label="Name" required hint="For example a builder's name, or Tier 2.">
            {(aria) => (
              <Input
                {...aria}
                autoFocus
                value={label}
                maxLength={80}
                placeholder="Metricon Homes"
                onChange={(event) => {
                  setLabel(event.target.value);
                }}
              />
            )}
          </Field>
          <Field id="rc-from" label="Prices start on" required>
            {(aria) => (
              <DatePicker
                {...aria}
                value={effectiveFrom}
                onChange={(event) => {
                  setEffectiveFrom(event.target.value);
                }}
              />
            )}
          </Field>
        </div>
        <PriceEditor
          rows={rows}
          onChange={setRows}
          labels={labels}
          singleRateItems={singleRateColumns(items, [])}
          multiRateItems={multiRateOf(items, rows)}
          disabled={create.isPending}
        />
      </div>
    </Dialog>
  );
}

/** Rename a rate card. Only the name changes; its prices and customers stay. */
export function RenameCardDialog({
  card,
  onClose,
}: {
  card: RateCardSummary;
  onClose: () => void;
}) {
  const toast = useToast();
  const rename = useRenameRateCard();
  const [label, setLabel] = useState(card.label);
  const [error, setError] = useState<string | null>(null);
  const changed = label.trim() !== '' && label.trim() !== card.label;

  const submit = async () => {
    if (label.trim() === '') {
      setError('Name the rate card');
      return;
    }
    try {
      await rename.mutateAsync({ id: card.id, label: label.trim() });
      toast.success(`Renamed to ${label.trim()}`);
      onClose();
    } catch (caught) {
      setError(reasonOf(caught));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title="Rename rate card"
      description="Only the name changes. Its prices and customers stay as they are."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={!changed || rename.isPending}
            className="w-full sm:w-auto"
          >
            {rename.isPending && <Spinner className="text-current" />}
            Save name
          </Button>
        </>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {error && <Alert variant="destructive" title={error} />}
        <Field id="rc-rename" label="Name" required>
          {(aria) => (
            <Input
              {...aria}
              autoFocus
              value={label}
              maxLength={80}
              onChange={(event) => {
                setLabel(event.target.value);
              }}
            />
          )}
        </Field>
      </form>
    </Dialog>
  );
}
