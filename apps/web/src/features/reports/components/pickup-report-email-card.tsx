import {
  PICKUP_REPORT_MAX_EMAILS,
  PICKUP_VOLUME_MAX_FREIGHT_ITEMS,
  type Account,
  type PickupReportEmail,
  type PickupReportSend,
} from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  Field,
  Input,
  Skeleton,
  Spinner,
  Switch,
  useToast,
} from '@plastago/ui';
import { FileSpreadsheetIcon, SendIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useFreightItems } from '@/features/freight-items/queries';
import { describeError } from '@/lib/error-message';
import { todayInSydney } from '@/lib/business-day';
import { formatDateTime } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import {
  usePickupReportEmail,
  useSavePickupReportEmail,
  useSendPickupReportEmail,
} from '../queries';
import { CustomerMultiPicker } from './customer-multi-picker';

/*
 * Matt, 16 Nov: "Need a way to setup monthly pickup volumes reports to be
 * automatically emailed to customers on the 1st of the month for the previous
 * month."
 *
 * On a customer's Preferences tab. New customers start with it ON (25 Nov);
 * with no address typed it goes to the Accounts contact, and a customer with
 * neither gets a warning bar. The file is the one "Download Excel" makes on
 * Reports → Pickup volumes, for this customer only.
 */

/** The line under the switch: who gets it, in words. */
function whoGetsIt(saved: PickupReportEmail): string {
  if (!saved.enabled) return 'Off — nothing is emailed.';
  if (saved.recipients.length === 0) return 'On — but nobody will get it yet.';
  if (saved.emails.length === 0) {
    return `On — goes to the contacts ticked Invoices, ${saved.recipients.join(', ')}, on the 1st.`;
  }
  return `On — ${saved.recipients.join(', ')} gets it on the 1st.`;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "a@b.com, c@d.com" → the addresses, lower-cased, once each. */
function parseEmails(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[,;\s]+/)
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part !== ''),
    ),
  ];
}

/** `2026-10` → "October 2026". */
function monthName(month: string): string {
  const [year = '0', number = '1'] = month.split('-');
  return new Date(Date.UTC(Number(year), Number(number) - 1, 1)).toLocaleString('en-AU', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** Last month, by the Sydney calendar — what "Send now" sends. */
function lastMonth(): string {
  const today = todayInSydney();
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return month === 1
    ? `${String(year - 1)}-12`
    : `${String(year)}-${String(month - 1).padStart(2, '0')}`;
}

const STATUS_WORDS: Record<PickupReportSend['status'], string> = {
  sending: 'Sending',
  sent: 'Sent',
  skipped: 'Not sent',
  failed: 'Failed',
  'switched-off': 'Not sent',
};

export function PickupReportEmailCard({ account }: { account: Account }) {
  const setting = usePickupReportEmail(account.id);

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>Monthly pickup report</CardTitle>
        <CardDescription>
          Emailed on the 1st of each month with last month’s pickups — the Excel file from Reports →
          Pickup volumes, for {account.name} only. Nothing is sent for a month with no pickups.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {setting.isPending ? (
          <Skeleton className="h-32 w-full" />
        ) : setting.isError ? (
          <Alert variant="destructive" title={describeError(setting.error).title} />
        ) : (
          // Keyed on what was saved, so the form starts again from it after a save.
          <PickupReportEmailForm
            key={`${String(setting.data.enabled)}|${setting.data.emails.join(',')}|${setting.data.freightItemIds.join(',')}`}
            account={account}
            saved={setting.data}
          />
        )}
      </CardContent>
    </Card>
  );
}

function PickupReportEmailForm({ account, saved }: { account: Account; saved: PickupReportEmail }) {
  const toast = useToast();
  const save = useSavePickupReportEmail(account.id);
  const send = useSendPickupReportEmail(account.id);
  const freightItems = useFreightItems();

  const [emailsText, setEmailsText] = useState(saved.emails.join(', '));
  const [itemIds, setItemIds] = useState<string[]>(saved.freightItemIds);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const itemOptions = useMemo(
    () =>
      (freightItems.data ?? []).map((item) => ({
        value: item.id,
        label: item.archived ? `${item.name} (switched off)` : item.name,
      })),
    [freightItems.data],
  );

  const emails = parseEmails(emailsText);
  const recipients = emails.length > 0 ? emails : saved.contactEmails;
  const dirty =
    emails.join(',') !== saved.emails.join(',') ||
    [...itemIds].sort().join(',') !== [...saved.freightItemIds].sort().join(',');
  const month = lastMonth();

  /** Checks the addresses; null when they are fine. */
  const emailProblem = (): string | null => {
    const bad = emails.find((email) => !EMAIL_PATTERN.test(email));
    if (bad) return `“${bad}” is not an email address`;
    if (emails.length > PICKUP_REPORT_MAX_EMAILS) {
      return `Up to ${String(PICKUP_REPORT_MAX_EMAILS)} email addresses`;
    }
    return null;
  };

  /** Saves everything on the card — the switch included, so nothing typed is lost. */
  const commit = async (enabled: boolean) => {
    const problem = emailProblem();
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    try {
      await save.mutateAsync({ enabled, emails, freightItemIds: itemIds });
      toast.success(
        enabled === saved.enabled
          ? 'Monthly pickup report saved'
          : enabled
            ? 'Monthly pickup report turned on'
            : 'Monthly pickup report turned off',
        enabled
          ? recipients.length > 0
            ? `Next one: the 1st, to ${recipients.join(', ')}.`
            : 'Nobody will get it until an email address is added.'
          : undefined,
      );
    } catch (caught) {
      const first = isServiceError(caught) ? Object.values(caught.fieldErrors)[0] : undefined;
      const described = describeError(caught);
      setError(first ?? described.detail ?? described.title);
    }
  };

  const sendNow = async () => {
    try {
      const result = await send.mutateAsync();
      setConfirming(false);
      if (result.status === 'sent') {
        toast.success(
          `${monthName(result.month)} report sent`,
          `To ${result.recipients.join(', ')} — ${String(result.pickups)} pickups.`,
        );
      } else {
        toast.error('Nothing was sent', result.note ?? undefined);
      }
    } catch (caught) {
      setConfirming(false);
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 gap-3">
          <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-full bg-accent text-accent-foreground">
            <FileSpreadsheetIcon aria-hidden className="size-5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium">Email it every month</p>
            <p className="text-sm text-muted-foreground">{whoGetsIt(saved)}</p>
          </div>
        </div>
        <Switch
          checked={saved.enabled}
          disabled={save.isPending}
          onCheckedChange={(next) => void commit(next)}
          aria-label="Email the monthly pickup report"
        />
      </div>

      {saved.switchedOff && (
        <Alert
          variant="warning"
          title="This email is switched off in Settings → Emails"
        >
          Nothing is sent to any customer until it is switched back on there.
        </Alert>
      )}
      {/* What is SAVED decides it: a typed but unsaved address still sends nothing. */}
      {saved.enabled && saved.recipients.length === 0 && (
        <Alert variant="warning" title="Nobody will get this report">
          Add an email address in Send to below, or tick Invoices on a contact with an email (Contacts
          tab). Until then, nothing is sent on the 1st.
        </Alert>
      )}
      {error && <Alert variant="destructive" title={error} />}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Field
          id={`pickup-report-emails-${account.id}`}
          label="Send to"
          hint={
            saved.contactEmails.length > 0
              ? `Up to ${String(PICKUP_REPORT_MAX_EMAILS)}, separated by commas. Left blank, it goes to the contacts ticked Invoices (${saved.contactEmails.join(', ')}).`
              : `Up to ${String(PICKUP_REPORT_MAX_EMAILS)}, separated by commas. Nobody on this customer is ticked Invoices with an email, so add one here.`
          }
        >
          {(aria) => (
            <Input
              {...aria}
              type="text"
              inputMode="email"
              autoComplete="off"
              placeholder={saved.contactEmails.join(', ') || 'e.g. reports@builder.com.au'}
              value={emailsText}
              onChange={(event) => {
                setEmailsText(event.target.value);
                setError(null);
              }}
            />
          )}
        </Field>
        <div className="flex flex-col gap-1.5">
          <span id={`pickup-report-items-${account.id}`} className="text-sm font-medium">
            Freight items
          </span>
          <CustomerMultiPicker
            labelId={`pickup-report-items-${account.id}`}
            noun={{ one: 'freight item', many: 'freight items' }}
            max={PICKUP_VOLUME_MAX_FREIGHT_ITEMS}
            options={itemOptions}
            value={itemIds}
            onChange={(ids) => {
              setItemIds(ids);
              setError(null);
            }}
          />
          <p className="text-xs text-muted-foreground">None ticked: every freight item.</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          onClick={() => void commit(saved.enabled)}
          disabled={!dirty || save.isPending}
          className="w-full sm:w-auto"
        >
          {save.isPending && <Spinner className="text-current" />}
          Save
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            setConfirming(true);
          }}
          disabled={dirty || recipients.length === 0 || saved.switchedOff || send.isPending}
          className="w-full sm:w-auto"
        >
          <SendIcon aria-hidden />
          Send {monthName(month)} now
        </Button>
        {dirty && (
          <span className="text-xs text-muted-foreground">Save your changes before sending.</span>
        )}
      </div>

      {saved.sends.length > 0 && (
        <div>
          <p className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Recent sends
          </p>
          <ul className="space-y-1.5 text-sm">
            {saved.sends.map((entry) => (
              <li key={`${entry.at}-${entry.month}-${entry.trigger}`}>
                <span className="font-medium">
                  {monthName(entry.month)} · {STATUS_WORDS[entry.status]}
                </span>
                <span className="text-muted-foreground">
                  {entry.status === 'sent'
                    ? ` — to ${entry.recipients.join(', ')}, ${String(entry.pickups)} ${entry.pickups === 1 ? 'pickup' : 'pickups'}`
                    : entry.note
                      ? ` — ${entry.note}`
                      : ''}
                  {entry.status === 'sent' && entry.note ? ` (${entry.note})` : ''}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {entry.trigger === 'schedule'
                    ? 'Automatic'
                    : `Sent now by ${entry.by ?? 'the office'}`}{' '}
                  · {formatDateTime(entry.at)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <Dialog
        open={confirming}
        onClose={() => {
          setConfirming(false);
        }}
        title={`Send the ${monthName(month)} report now?`}
        description={`To ${recipients.join(', ')}. It is recorded here; the automatic send on the 1st still happens if it is on.`}
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setConfirming(false);
              }}
              className="w-full sm:w-auto"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void sendNow()}
              disabled={send.isPending}
              className="w-full sm:w-auto"
            >
              {send.isPending && <Spinner className="text-current" />}
              Send now
            </Button>
          </>
        }
      >
        <p className="py-2 text-sm text-muted-foreground">
          {itemIds.length > 0
            ? `${String(itemIds.length)} freight ${itemIds.length === 1 ? 'item' : 'items'} only.`
            : 'Every freight item.'}{' '}
          Nothing is sent if there were no pickups in {monthName(month)}.
        </p>
      </Dialog>
    </div>
  );
}
