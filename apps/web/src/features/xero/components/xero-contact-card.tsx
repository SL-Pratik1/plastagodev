import {
  XERO_LINK_STATE_LABELS,
  type XeroContactOption,
  type XeroCustomerLink,
  type XeroLinkState,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  Dialog,
  Input,
  Skeleton,
  Spinner,
  cn,
  useToast,
} from '@plastago/ui';
import { CheckIcon, Link2Icon, SearchIcon, UnlinkIcon } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '@/features/auth/auth-context';
import {
  useLinkXeroContact,
  useUnlinkXeroContact,
  useXeroContactLink,
  useXeroContactSearch,
} from '@/features/xero/queries';
import { describeXeroError } from '@/features/xero/xero-error';
import { formatDateTime } from '@/lib/format';
import { useDebouncedValue } from '@/lib/use-debounced-value';

/**
 * The customer's Xero contact (27 Nov show-and-tell, Matt 1:15–1:24).
 *
 * "Somewhere in the customer's card where it pulls the list of customers that
 * are in Xero and links it to that customer" — like TransVirtual's Finance tab.
 * Montana Homes trades as Montana Homes and is billed in Xero as Western Star
 * Civil and Construction; this card is where the office says so, once.
 *
 * Link, Change and Unlink. Linking needs Xero connected; unlinking never does.
 */

const LINK_BADGE: Record<XeroLinkState, 'success' | 'warning' | 'destructive'> = {
  linked: 'success',
  'not-linked': 'warning',
  'needs-relink': 'destructive',
};

export function XeroLinkBadge({ state }: { state: XeroLinkState }) {
  return (
    // Never wrapped: in the Customers grid's narrow column "Not / linked" reads as two badges.
    <Badge variant={LINK_BADGE[state]} className="whitespace-nowrap">
      {XERO_LINK_STATE_LABELS[state]}
    </Badge>
  );
}

export function XeroContactCard({ accountId }: { accountId: string }) {
  const link = useXeroContactLink(accountId);
  const [picking, setPicking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  return (
    <Card role="region" aria-label="Xero contact">
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <CardTitle>Xero contact</CardTitle>
        {link.data && <XeroLinkBadge state={link.data.state} />}
      </CardHeader>
      <CardContent>
        {link.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-56" />
          </div>
        ) : link.isError ? (
          <Alert variant="destructive" title={describeXeroError(link.error).title}>
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              onClick={() => void link.refetch()}
            >
              Try again
            </Button>
          </Alert>
        ) : (
          <LinkBody
            view={link.data}
            onPick={() => {
              setPicking(true);
            }}
            onUnlink={() => {
              setUnlinking(true);
            }}
          />
        )}
      </CardContent>

      {link.data && (
        <>
          <XeroContactDialog
            // Remounted per open, so the search starts empty every time.
            key={picking ? 'open' : 'closed'}
            view={link.data}
            open={picking}
            onClose={() => {
              setPicking(false);
            }}
          />
          <UnlinkDialog
            view={link.data}
            open={unlinking}
            onClose={() => {
              setUnlinking(false);
            }}
          />
        </>
      )}
    </Card>
  );
}

function LinkBody({
  view,
  onPick,
  onUnlink,
}: {
  view: XeroCustomerLink;
  onPick: () => void;
  onUnlink: () => void;
}) {
  const xeroReady = view.xero.state === 'connected';
  const { link } = view;

  return (
    <div className="space-y-3">
      {link ? (
        <div>
          <p className="font-medium break-words">{link.contactName}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {link.source === 'auto-name'
              ? `Matched by its exact name when an invoice was sent · ${formatDateTime(link.linkedAt)}`
              : `Linked by ${link.linkedByName ?? 'the office'} · ${formatDateTime(link.linkedAt)}`}
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Not linked to a Xero contact.</p>
      )}

      {view.state === 'needs-relink' && link && (
        <Alert variant="destructive" title="Relink this customer">
          {link.otherOrganisationName
            ? `This contact is in a different Xero organisation (${link.otherOrganisationName}), not ${view.xero.organisationName ?? 'the one connected now'}.`
            : link.problem}{' '}
          Its invoices won’t go to Xero until it’s linked to an active contact.
        </Alert>
      )}

      {view.state === 'not-linked' && view.xero.state !== 'not-configured' && (
        <Alert variant="warning" title="Link before invoices go to Xero">
          An invoice goes to a Xero contact named exactly “{view.accountName}” if there is one, and
          links it. If there isn’t, the invoice waits until this customer is linked.
        </Alert>
      )}

      {!xeroReady && view.xero.message && <XeroUnavailable message={view.xero.message} />}

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={link ? 'outline' : 'default'}
          onClick={onPick}
          disabled={!xeroReady}
        >
          <Link2Icon aria-hidden />
          {link ? 'Change' : 'Link'}
        </Button>
        {link && (
          <Button size="sm" variant="ghost" onClick={onUnlink}>
            <UnlinkIcon aria-hidden />
            Unlink
          </Button>
        )}
      </div>
    </div>
  );
}

/** Xero off, not connected or lapsed — and, for the one who can fix it, where. */
function XeroUnavailable({ message }: { message: string }) {
  const { user } = useAuth();
  const isSuperAdmin = user?.roles.includes('super-admin') ?? false;

  return (
    <Alert variant="neutral">
      {message}{' '}
      {isSuperAdmin && (
        <Link
          to="/admin/xero"
          className="focus-ring rounded font-medium text-primary underline underline-offset-4"
        >
          Open the Xero page
        </Link>
      )}
    </Alert>
  );
}

/* ── The picker ──────────────────────────────────────────────────────────── */

function XeroContactDialog({
  view,
  open,
  onClose,
}: {
  view: XeroCustomerLink;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const linkContact = useLinkXeroContact(view.accountId);
  const [typed, setTyped] = useState('');
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<XeroContactOption | null>(null);

  // The API is only asked once typing pauses — every ask can reach Xero.
  const search = useDebouncedValue(typed.trim(), 350);
  const results = useXeroContactSearch(search, page, open);
  // Typed but not yet asked, or asked and not yet answered: the list on screen
  // is the PREVIOUS search's, so it is dimmed rather than offered as current.
  const updating = results.isFetching || typed.trim() !== search;
  const current = view.link?.contactId ?? null;
  const contacts = results.data?.contacts ?? [];
  const others = picked?.linkedTo.filter((customer) => customer.accountId !== view.accountId) ?? [];

  const submit = async () => {
    if (!picked) return;
    try {
      const saved = await linkContact.mutateAsync(picked.contactId);
      toast.success(
        current ? 'Xero contact changed' : 'Linked to Xero',
        `${view.accountName}’s invoices now go to “${saved.link?.contactName ?? picked.name}”.`,
      );
      onClose();
    } catch (caught) {
      const described = describeXeroError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      title={current ? 'Change Xero contact' : 'Link to a Xero contact'}
      description={`Pick the contact in ${results.data?.organisationName ?? view.xero.organisationName ?? 'Xero'} that ${view.accountName}’s invoices go to.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={linkContact.isPending}>
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={!picked || picked.contactId === current || linkContact.isPending}
          >
            {linkContact.isPending && <Spinner label="Linking" />}
            {current ? 'Change contact' : 'Link contact'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="relative">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            type="search"
            aria-label="Search Xero contacts"
            placeholder="Search by name, email or account number"
            className="pl-9"
            value={typed}
            maxLength={100}
            onChange={(event) => {
              setTyped(event.target.value);
              setPage(1);
            }}
          />
        </div>

        {results.isError ? (
          <Alert variant="destructive" title={describeXeroError(results.error).title}>
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              onClick={() => void results.refetch()}
            >
              Try again
            </Button>
          </Alert>
        ) : results.isPending ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Spinner label="Loading Xero contacts" /> Loading contacts from Xero…
          </div>
        ) : contacts.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {search
              ? `No active Xero contacts match “${search}”.`
              : `There are no active contacts in ${results.data.organisationName}.`}
          </p>
        ) : (
          <div
            role="radiogroup"
            aria-label="Xero contacts"
            aria-busy={updating}
            className={cn(
              'max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border',
              updating && 'pointer-events-none opacity-60',
            )}
          >
            {contacts.map((contact) => {
              const selected = picked?.contactId === contact.contactId;
              const isCurrent = contact.contactId === current;
              const sharedWith = contact.linkedTo.filter(
                (customer) => customer.accountId !== view.accountId,
              );
              return (
                <button
                  key={contact.contactId}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setPicked(contact);
                  }}
                  className={cn(
                    'focus-ring flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-muted/60',
                    selected && 'bg-primary/8',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border',
                      selected
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border',
                    )}
                  >
                    {selected && <CheckIcon className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium break-words">{contact.name}</span>
                      {isCurrent && <Badge variant="success">Linked now</Badge>}
                    </span>
                    {(contact.email ?? contact.accountNumber) && (
                      <span className="block text-xs break-words text-muted-foreground">
                        {[
                          contact.email,
                          contact.accountNumber && `Account ${contact.accountNumber}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    )}
                    {sharedWith.length > 0 && (
                      <span className="block text-xs text-muted-foreground">
                        Also linked to:{' '}
                        {sharedWith
                          .map((customer) => `${customer.name} (${customer.code})`)
                          .join(', ')}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {results.data && (page > 1 || results.data.hasMore) && (
          <div className="flex items-center justify-between gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={page <= 1 || results.isFetching}
              onClick={() => {
                setPage((value) => Math.max(1, value - 1));
              }}
            >
              Previous
            </Button>
            <span className="text-xs text-muted-foreground">Page {page}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={!results.data.hasMore || results.isFetching}
              onClick={() => {
                setPage((value) => value + 1);
              }}
            >
              Next
            </Button>
          </div>
        )}

        {picked && others.length > 0 && (
          <Alert variant="info">
            “{picked.name}” is also linked to {others.map((customer) => customer.name).join(', ')}.
            Invoices for {others.length === 1 ? 'both customers' : 'all of them'} will go to this
            one Xero contact.
          </Alert>
        )}
      </div>
    </Dialog>
  );
}

/* ── Unlink ──────────────────────────────────────────────────────────────── */

function UnlinkDialog({
  view,
  open,
  onClose,
}: {
  view: XeroCustomerLink;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const unlink = useUnlinkXeroContact(view.accountId);
  const name = view.link?.contactName ?? 'its Xero contact';

  const confirm = async () => {
    try {
      await unlink.mutateAsync();
      toast.success('Unlinked from Xero', `${view.accountName} is no longer linked to “${name}”.`);
      onClose();
    } catch (caught) {
      const described = describeXeroError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <ConfirmDialog
      open={open}
      onCancel={onClose}
      onConfirm={() => void confirm()}
      tone="destructive"
      pending={unlink.isPending}
      confirmLabel="Unlink"
      title="Unlink from Xero?"
      description={`${view.accountName}’s invoices will stop going to “${name}”. Until it’s linked again, an invoice goes to a Xero contact named exactly “${view.accountName}” if there is one, or waits. Invoices already in Xero are not changed.`}
    />
  );
}
