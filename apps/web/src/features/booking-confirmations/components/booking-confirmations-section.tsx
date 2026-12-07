import {
  BOOKING_CONFIRMATION_FIELDS,
  BOOKING_CONFIRMATION_MAX_LENGTH,
  BOOKING_CONFIRMATION_PLACEHOLDERS,
  BOOKING_CONFIRMATION_PLACEHOLDER_LABELS,
  BookingConfirmationWriteSchema,
  formatBookingFee,
  renderBookingConfirmations,
  type BookingConfirmationField,
  type BookingConfirmationPlaceholder,
  type BookingConfirmationSettings,
  type BookingConfirmationText,
} from '@plastago/shared';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  ConfirmDialog,
  ErrorState,
  Field,
  Input,
  Label,
  Skeleton,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { RotateCcwIcon, SaveIcon, Undo2Icon } from 'lucide-react';
import { useState } from 'react';
import { describeError } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { isServiceError } from '@/services/service-error';
import {
  useBookingConfirmationSettings,
  useResetBookingConfirmations,
  useSaveBookingConfirmations,
} from '../queries';

/**
 * Settings → Booking form (client, 7 Dec: "Confirm before you book" "needs to
 * be edited/editable").
 *
 * The words around the three ticks on the customer's booking form. Only the
 * words: there are always three ticks, and each answer is recorded exactly as
 * before. The two fees are placeholders, filled in from each customer's own
 * rate card when the form is drawn — the preview uses the standard prices and
 * says so.
 *
 * The preview is drawn with the same `renderBookingConfirmations` the API
 * uses for the portal, so it is word for word what a customer on the standard
 * prices reads.
 */
export function BookingConfirmationsSection() {
  const { data, isPending, isError, error, refetch } = useBookingConfirmationSettings();

  if (isPending) return <Skeleton className="h-96 w-full" />;
  if (isError) {
    const described = describeError(error);
    return (
      <ErrorState
        title={described.title}
        description={described.detail}
        onRetry={() => void refetch()}
      />
    );
  }

  // Re-seeded after a save or a reset — both stamp a new `updatedAt`.
  return <WordingEditor key={data.updatedAt ?? 'never-saved'} settings={data} />;
}

/** What each piece is called on this screen. */
const FIELD_LABELS: Record<BookingConfirmationField, string> = {
  title: 'Title',
  intro: 'Line under the title',
  readyLabel: 'What the customer confirms',
  readyHint: 'Small print under it',
  accessLabel: 'What the customer confirms',
  accessHint: 'Small print under it',
  cleanLabel: 'What the customer confirms',
  cleanHint: 'Small print under it',
};

/** Where the insert buttons say they will put a placeholder. */
const TARGET_NAMES: Record<BookingConfirmationField, string> = {
  title: 'the title',
  intro: 'the line under the title',
  readyLabel: 'tick 1',
  readyHint: 'tick 1’s small print',
  accessLabel: 'tick 2',
  accessHint: 'tick 2’s small print',
  cleanLabel: 'tick 3',
  cleanHint: 'tick 3’s small print',
};

/** The three ticks, by what each one is for. The stored answer names stay as they were. */
const TICKS = [
  { n: 1, about: 'Stacked and ready', label: 'readyLabel', hint: 'readyHint' },
  { n: 2, about: 'A truck can reach it', label: 'accessLabel', hint: 'accessHint' },
  { n: 3, about: 'Free of other waste', label: 'cleanLabel', hint: 'cleanHint' },
] as const;

/** Rows for the longer pieces, so the box fits what is in it on a phone. */
const MULTI_LINE: ReadonlySet<BookingConfirmationField> = new Set([
  'intro',
  'readyHint',
  'accessHint',
  'cleanHint',
]);

type FieldErrors = Partial<Record<BookingConfirmationField, string>>;

function WordingEditor({ settings }: { settings: BookingConfirmationSettings }) {
  const toast = useToast();
  const save = useSaveBookingConfirmations();
  const reset = useResetBookingConfirmations();

  const [draft, setDraft] = useState<BookingConfirmationText>(settings.current);
  /** What the server refused on the last save — cleared as the field is edited. */
  const [serverErrors, setServerErrors] = useState<FieldErrors>({});
  /** The piece the insert buttons write into: the one last typed in. */
  const [target, setTarget] = useState<BookingConfirmationField>('intro');
  const [confirmReset, setConfirmReset] = useState(false);

  const dirty = BOOKING_CONFIRMATION_FIELDS.some(
    (field) => draft[field] !== settings.current[field],
  );
  useUnsavedChanges(dirty);

  /*
   * Checked as it is typed, with the schema the API checks it with — so a
   * Save that the server would refuse is never offered.
   */
  const parsed = BookingConfirmationWriteSchema.safeParse(draft);
  const liveErrors: FieldErrors = {};
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path[0] as BookingConfirmationField | undefined;
      if (field && liveErrors[field] === undefined) liveErrors[field] = issue.message;
    }
  }
  const errorOf = (field: BookingConfirmationField) => liveErrors[field] ?? serverErrors[field];
  const valid = parsed.success;

  const update = (field: BookingConfirmationField, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setServerErrors((current) => ({ ...current, [field]: undefined }));
  };

  /**
   * Drops `{name}` where the cursor is in the piece last typed in. The box is
   * found by its id at click time — a ref per box would be read during render.
   */
  const insert = (name: BookingConfirmationPlaceholder) => {
    const tag = `{${name}}`;
    const found = document.getElementById(inputIdOf(target));
    const element =
      found instanceof HTMLInputElement || found instanceof HTMLTextAreaElement ? found : null;
    const value = draft[target];
    const start = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? start;
    update(target, value.slice(0, start) + tag + value.slice(end));
    window.requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(start + tag.length, start + tag.length);
    });
  };

  const submit = async () => {
    if (!parsed.success) return;
    try {
      await save.mutateAsync(parsed.data);
      toast.success(
        'Booking form saved',
        'Customers see the new wording the next time they open the booking form.',
      );
    } catch (caught) {
      if (isServiceError(caught)) {
        const fromServer: FieldErrors = {};
        for (const field of BOOKING_CONFIRMATION_FIELDS) {
          const message = caught.fieldErrors[field];
          if (message !== undefined) fromServer[field] = message;
        }
        setServerErrors(fromServer);
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const restore = async () => {
    try {
      await reset.mutateAsync();
      setConfirmReset(false);
      toast.success('The booking form is back to its default wording');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const fees = settings.standardFees;
  const sample: Record<BookingConfirmationPlaceholder, string> = {
    futileFee: formatBookingFee(fees.futileFee) ?? 'no amount',
    contaminationFee: formatBookingFee(fees.contaminationFee) ?? 'no amount',
  };
  // The draft as it would be saved — trimmed — so the preview is what a customer reads.
  const preview = renderBookingConfirmations(parsed.success ? parsed.data : trimmed(draft), fees);

  const fieldProps = (field: BookingConfirmationField, required: boolean) => ({
    field,
    value: draft[field],
    defaultValue: settings.defaults[field],
    required,
    error: errorOf(field),
    onChange: (value: string) => {
      update(field, value);
    },
    onFocus: () => {
      setTarget(field);
    },
  });

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle className="flex flex-wrap items-center gap-2">
            Confirm before you book
            {settings.isDefault ? (
              <Badge variant="outline">Default wording</Badge>
            ) : (
              <Badge variant="secondary">Edited</Badge>
            )}
          </CardTitle>
          <CardDescription>
            The three ticks a customer makes on every booking, on the portal’s Book a pickup form.
            You can change the words. There are always three ticks, and each answer is recorded
            against the customer’s name and the time, as before.
          </CardDescription>
          {settings.updatedBy !== null && settings.updatedAt !== null && (
            <p className="mt-1 text-xs text-muted-foreground">
              Last changed by {settings.updatedBy} on {formatDateTime(settings.updatedAt)}
            </p>
          )}
        </div>
      </CardHeader>

      <CardContent className="grid gap-6 xl:grid-cols-2">
        <div className="min-w-0 space-y-5">
          <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
            <p className="text-sm font-medium">Fees you can drop in</p>
            <p className="text-xs text-muted-foreground">
              Each customer sees their own price from their rate card. Click into a box, then a
              button — it goes in at the cursor, in{' '}
              <span className="font-medium text-foreground">{TARGET_NAMES[target]}</span>.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {BOOKING_CONFIRMATION_PLACEHOLDERS.map((name) => (
                <button
                  key={name}
                  type="button"
                  title={BOOKING_CONFIRMATION_PLACEHOLDER_LABELS[name]}
                  // Keeps the cursor where it was in the box being typed in.
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onClick={() => {
                    insert(name);
                  }}
                  className="focus-ring rounded-md border border-border bg-background px-2 py-1 font-mono text-xs hover:bg-muted"
                >
                  {`{${name}}`}
                  <span className="ml-1.5 font-sans text-muted-foreground">= {sample[name]}</span>
                </button>
              ))}
            </div>
            <ul className="space-y-0.5 text-xs text-muted-foreground">
              {BOOKING_CONFIRMATION_PLACEHOLDERS.map((name) => (
                <li key={name}>
                  <span className="font-mono">{`{${name}}`}</span> —{' '}
                  {BOOKING_CONFIRMATION_PLACEHOLDER_LABELS[name]}, ex GST
                </li>
              ))}
            </ul>
          </div>

          <WordingField {...fieldProps('title', true)} label={FIELD_LABELS.title} />
          <WordingField {...fieldProps('intro', false)} label={FIELD_LABELS.intro} />

          {TICKS.map((tick) => (
            <fieldset key={tick.n} className="space-y-3 rounded-lg border border-border p-3">
              <legend className="px-1 text-sm font-semibold">
                Tick {tick.n} · {tick.about}
              </legend>
              <WordingField {...fieldProps(tick.label, true)} label={FIELD_LABELS[tick.label]} />
              <WordingField {...fieldProps(tick.hint, false)} label={FIELD_LABELS[tick.hint]} />
            </fieldset>
          ))}

          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void submit()} disabled={!dirty || !valid || save.isPending}>
              {save.isPending ? <Spinner label="Saving" /> : <SaveIcon aria-hidden />}
              Save changes
            </Button>
            {dirty && (
              <Button
                variant="outline"
                onClick={() => {
                  setDraft(settings.current);
                  setServerErrors({});
                }}
              >
                <Undo2Icon aria-hidden />
                Undo changes
              </Button>
            )}
            {!settings.isDefault && (
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirmReset(true);
                }}
              >
                <RotateCcwIcon aria-hidden />
                Reset to default
              </Button>
            )}
          </div>
          {dirty && !valid && (
            <p role="status" className="text-xs text-destructive">
              Fix the boxes marked in red to save.
            </p>
          )}
        </div>

        <div className="min-w-0 space-y-2 xl:sticky xl:top-4 xl:self-start">
          <p className="text-sm font-medium">Preview</p>
          <p className="text-xs text-muted-foreground">
            Preview uses the standard prices; each customer sees their own.
          </p>
          <BoxPreview text={preview} />
          <p className="text-xs text-muted-foreground">
            Where a customer has no amount for a fee, the amount is left out — “a futile fee
            applies” — so write the wording to read well either way.
          </p>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmReset}
        onCancel={() => {
          setConfirmReset(false);
        }}
        onConfirm={() => void restore()}
        title="Reset the booking form to its default wording?"
        description="Your edits are removed, and every customer sees the wording the booking form shipped with."
        confirmLabel="Reset to default"
        tone="destructive"
        pending={reset.isPending}
      />
    </Card>
  );
}

/* ── Pieces ─────────────────────────────────────────────────────────────── */

interface WordingFieldProps {
  field: BookingConfirmationField;
  label: string;
  value: string;
  defaultValue: string;
  required: boolean;
  error: string | undefined;
  onChange: (value: string) => void;
  onFocus: () => void;
}

/** The id of a piece's box — the insert buttons find the cursor through it. */
function inputIdOf(field: BookingConfirmationField): string {
  return `bc-${field}`;
}

function WordingField({
  field,
  label,
  value,
  defaultValue,
  required,
  error,
  onChange,
  onFocus,
}: WordingFieldProps) {
  const max = BOOKING_CONFIRMATION_MAX_LENGTH[field];
  const length = value.trim().length;
  const offDefault = value !== defaultValue;

  return (
    <Field
      id={inputIdOf(field)}
      label={label}
      required={required}
      error={error}
      hint={
        <span className="flex flex-wrap items-center justify-between gap-x-3">
          <span className={length > max ? 'text-destructive' : undefined}>
            {length} / {max}
            {!required && ' · may be left blank'}
          </span>
          {offDefault && (
            <button
              type="button"
              className="focus-ring rounded-sm underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                onChange(defaultValue);
              }}
            >
              Use the default wording
            </button>
          )}
        </span>
      }
    >
      {(aria) =>
        MULTI_LINE.has(field) ? (
          <Textarea
            {...aria}
            rows={field === 'intro' ? 3 : 2}
            value={value}
            onFocus={onFocus}
            onChange={(event) => {
              onChange(event.target.value);
            }}
          />
        ) : (
          <Input
            {...aria}
            value={value}
            onFocus={onFocus}
            onChange={(event) => {
              onChange(event.target.value);
            }}
          />
        )
      }
    </Field>
  );
}

/**
 * The box as the booking form draws it — the same card, the same rows. The
 * ticks work, so it can be tried, but nothing here is saved.
 */
function BoxPreview({ text }: { text: BookingConfirmationText }) {
  const rows = [
    { id: 'bc-preview-ready', label: text.readyLabel, hint: text.readyHint },
    { id: 'bc-preview-access', label: text.accessLabel, hint: text.accessHint },
    { id: 'bc-preview-clean', label: text.cleanLabel, hint: text.cleanHint },
  ];
  return (
    <Card className="border-warning/40" data-testid="booking-confirmations-preview">
      <CardHeader>
        <CardTitle className="text-base">{text.title || '…'}</CardTitle>
        {text.intro !== '' && <p className="text-xs text-muted-foreground">{text.intro}</p>}
      </CardHeader>
      <CardContent className="space-y-3">
        {rows.map((row) => (
          <div key={row.id} className="flex items-start gap-3">
            <Checkbox id={row.id} />
            <div className="min-w-0">
              <Label htmlFor={row.id} className="font-normal">
                {row.label || '…'}
              </Label>
              {row.hint !== '' && <p className="text-xs text-muted-foreground">{row.hint}</p>}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function trimmed(text: BookingConfirmationText): BookingConfirmationText {
  return Object.fromEntries(
    BOOKING_CONFIRMATION_FIELDS.map((field) => [field, text[field].trim()]),
  ) as BookingConfirmationText;
}
