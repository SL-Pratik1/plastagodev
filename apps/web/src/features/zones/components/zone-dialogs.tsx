import type { ZoneSummary } from '@plastago/shared';
import { Alert, Button, Dialog, Field, Input, Spinner, useToast } from '@plastago/ui';
import { useState } from 'react';
import { useCreateZone, useRenameZone } from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';

/**
 * New zone (20 Nov): a name, and nothing else.
 *
 * The copy-prices and adjust boxes that used to be here are gone — prices are
 * set on the rate cards ("Set prices" on the zone), and the area is the next
 * step, opened straight after.
 */
export function NewZoneDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (zone: ZoneSummary) => void;
}) {
  const toast = useToast();
  const create = useCreateZone();
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (label.trim() === '') {
      setError('Name the zone — it shows on every quote and rate card');
      return;
    }
    setError(null);
    try {
      const zone = await create.mutateAsync({ label: label.trim(), copyRatesFromZoneId: null });
      toast.success(`${zone.label} added`, 'Next: choose its area, then set its prices.');
      onCreated(zone);
    } catch (caught) {
      const described = describeError(caught);
      // A duplicate name comes back as a conflict with the server's own sentence.
      setError(described.detail ? `${described.title}. ${described.detail}` : described.title);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="New zone"
      description="An area you charge by, such as Central Coast."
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
            Add zone
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {error && <Alert variant="destructive" title={error} />}
        <Field id="zone-name" label="Name" required hint="How it reads on quotes and rate cards.">
          {(aria) => (
            <Input
              {...aria}
              autoFocus
              value={label}
              placeholder="Central Coast"
              maxLength={60}
              onChange={(event) => {
                setLabel(event.target.value);
              }}
            />
          )}
        </Field>
        <ol className="space-y-1 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
          <li>
            <span className="font-medium text-foreground">Next:</span> choose its area — a centre
            and a distance — to add its suburbs.
          </li>
          <li>
            <span className="font-medium text-foreground">Then:</span> set its prices on each rate
            card. Until then, nothing can be booked in it.
          </li>
        </ol>
      </form>
    </Dialog>
  );
}

/** Rename a zone. Jobs and invoices keep the name they were priced under. */
export function EditZoneDialog({ zone, onClose }: { zone: ZoneSummary; onClose: () => void }) {
  const toast = useToast();
  const rename = useRenameZone();
  const [label, setLabel] = useState(zone.label);
  const [error, setError] = useState<string | null>(null);
  const changed = label.trim() !== '' && label.trim() !== zone.label;

  const submit = async () => {
    if (label.trim() === '') {
      setError('Name the zone');
      return;
    }
    if (!changed) {
      onClose();
      return;
    }
    try {
      await rename.mutateAsync({ id: zone.id, label: label.trim() });
      toast.success(`Renamed to ${label.trim()}`);
      onClose();
    } catch (caught) {
      setError(describeError(caught).title);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit ${zone.label}`}
      description="Jobs and invoices already raised keep the name they were priced under."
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
            Save changes
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {error && <Alert variant="destructive" title={error} />}
        <Field id="zone-rename" label="Name" required>
          {(aria) => (
            <Input
              {...aria}
              autoFocus
              value={label}
              maxLength={60}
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
