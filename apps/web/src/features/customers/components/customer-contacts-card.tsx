import {
  CONTACTS_PER_ACCOUNT_MAX,
  ContactDraftSchema,
  type Account,
  type Contact,
  type ContactDraft,
  type ContactDraftInput,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  useToast,
} from '@plastago/ui';
import { zodResolver } from '@hookform/resolvers/zod';
import { MailIcon, PencilIcon, PlusIcon, SmartphoneIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useContactMutations } from '@/features/customers/queries';
import { describeError } from '@/lib/error-message';
import { formatMobile } from '@/lib/format';
import { isServiceError } from '@/services/service-error';

/**
 * A customer's contacts, and which emails each one gets (Matt, 7 Dec:
 * *"invoices to accounts contacts, pickup emails to site contacts, with
 * editable recipients"*).
 *
 * Two ticks per person rather than one role: at a small builder the same
 * person pays the invoices and runs the site, and at a large one three people
 * want the invoices. The portal shows this list but cannot change it — the
 * office decides who is on it (agreed 8 Dec).
 */
export function CustomerContactsCard({
  account,
  canEdit,
}: {
  account: Account;
  /** Super Admin, Operations and Office Staff — the roles that edit the details. */
  canEdit: boolean;
}) {
  const toast = useToast();
  const { remove } = useContactMutations(account.id);
  /** `null` closed, `'new'` adding, or the contact being edited. */
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [removing, setRemoving] = useState<Contact | null>(null);

  const contacts = account.contacts;
  const invoiceContacts = contacts.filter((contact) => contact.receivesInvoices && contact.email);
  const pickupContacts = contacts.filter(
    (contact) => contact.receivesPickupEmails && contact.email,
  );
  const full = contacts.length >= CONTACTS_PER_ACCOUNT_MAX;

  const confirmRemove = async () => {
    if (!removing) return;
    try {
      await remove.mutateAsync(removing.id);
      toast.success(`${removing.name} removed`, 'They get no more emails for this customer.');
      setRemoving(null);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  /* Removing the last person ticked for invoices leaves invoices going nowhere. */
  const removingLastInvoices =
    removing !== null &&
    removing.receivesInvoices &&
    invoiceContacts.filter((contact) => contact.id !== removing.id).length === 0;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle>Contacts</CardTitle>
          <CardDescription>
            Invoices go to everyone ticked Invoices. Pickup emails go to the site contact on the
            job, and a copy to everyone ticked Pickup emails.
          </CardDescription>
        </div>
        {canEdit && (
          <Button
            size="sm"
            onClick={() => {
              setEditing('new');
            }}
            disabled={full}
            title={full ? `Up to ${String(CONTACTS_PER_ACCOUNT_MAX)} contacts` : undefined}
          >
            <PlusIcon aria-hidden className="size-4" />
            Add contact
          </Button>
        )}
      </CardHeader>

      <CardContent className="space-y-4">
        {invoiceContacts.length === 0 && (
          <Alert variant="warning" title="Nobody gets invoices">
            {canEdit
              ? 'Their invoices are not emailed until a contact with an email is ticked Invoices.'
              : 'Their invoices are not emailed until the office ticks Invoices on a contact.'}
          </Alert>
        )}

        {contacts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No contacts yet. Pickup emails still go to the site contact typed on each job.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {contacts.map((contact) => (
              <li key={contact.id} className="flex flex-wrap items-center gap-3 py-3">
                {/* Full width on a phone, so the labels and buttons drop below a long email. */}
                <div className="w-full min-w-0 sm:w-auto sm:flex-1">
                  <p className="text-sm font-medium">{contact.name}</p>
                  <p className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    {contact.email && (
                      <span className="flex min-w-0 items-center gap-1 break-all">
                        <MailIcon aria-hidden className="size-3 shrink-0" />
                        {contact.email}
                      </span>
                    )}
                    {contact.mobile && (
                      <span className="flex items-center gap-1">
                        <SmartphoneIcon aria-hidden className="size-3" />
                        {formatMobile(contact.mobile)}
                      </span>
                    )}
                  </p>
                  {/* The customer's own switches, from their portal. */}
                  {contact.email && !contact.notifyByEmail && (
                    <p className="mt-1 text-xs text-warning">
                      The customer switched email off for this person in their portal, so they get
                      no emails.
                    </p>
                  )}
                </div>

                <span className="flex flex-wrap gap-1">
                  {contact.receivesInvoices && <Badge variant="secondary">Invoices</Badge>}
                  {contact.receivesPickupEmails && <Badge variant="secondary">Pickup emails</Badge>}
                  {!contact.receivesInvoices && !contact.receivesPickupEmails && (
                    <Badge variant="outline">No emails</Badge>
                  )}
                </span>

                {canEdit && (
                  <span className="ml-auto flex gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Edit ${contact.name}`}
                      onClick={() => {
                        setEditing(contact);
                      }}
                    >
                      <PencilIcon aria-hidden className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${contact.name}`}
                      onClick={() => {
                        setRemoving(contact);
                      }}
                    >
                      <Trash2Icon aria-hidden className="size-4" />
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}

        {contacts.length > 0 && pickupContacts.length === 0 && (
          <p className="text-xs text-muted-foreground">
            Nobody is ticked Pickup emails, so they go only to the site contact on each job.
          </p>
        )}
      </CardContent>

      {editing !== null && (
        <ContactDialog
          // A fresh form for each opening, so nothing typed last time survives.
          key={editing === 'new' ? 'new' : editing.id}
          accountId={account.id}
          contact={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}

      <ConfirmDialog
        open={removing !== null}
        onCancel={() => {
          setRemoving(null);
        }}
        onConfirm={() => void confirmRemove()}
        title={removing ? `Remove ${removing.name}?` : 'Remove contact?'}
        description={
          removingLastInvoices
            ? 'They are the only person ticked Invoices, so this customer’s invoices will not be emailed until you tick someone else.'
            : 'They get no more emails for this customer. Jobs that name them as the site contact keep that name.'
        }
        confirmLabel="Remove contact"
        tone="destructive"
        pending={remove.isPending}
      />
    </Card>
  );
}

/** Add a contact, or change one. */
function ContactDialog({
  accountId,
  contact,
  onClose,
}: {
  accountId: string;
  contact: Contact | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const { add, update } = useContactMutations(accountId);
  const saving = add.isPending || update.isPending;

  const {
    register,
    handleSubmit,
    formState: { errors },
    setError,
  } = useForm<ContactDraftInput, unknown, ContactDraft>({
    resolver: zodResolver(ContactDraftSchema),
    mode: 'onTouched',
    defaultValues: {
      name: contact?.name ?? '',
      email: contact?.email ?? '',
      mobile: contact?.mobile ? formatMobile(contact.mobile) : '',
      // A new contact is usually added for one of the two; neither is assumed.
      receivesInvoices: contact?.receivesInvoices ?? false,
      receivesPickupEmails: contact?.receivesPickupEmails ?? false,
    },
  });

  const submit = handleSubmit(async (draft) => {
    try {
      if (contact) {
        await update.mutateAsync({ contactId: contact.id, draft });
        toast.success(`${draft.name} saved`, 'Their emails follow the new details from now on.');
      } else {
        await add.mutateAsync(draft);
        toast.success(`${draft.name} added`, whatTheyGet(draft));
      }
      onClose();
    } catch (caught) {
      // The server owns the duplicate check; its message goes on the field.
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          setError(field as keyof ContactDraft, { type: 'server', message });
        }
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={contact ? `Edit ${contact.name}` : 'Add a contact'}
      description="Invoices and pickup emails are sent by email, so a ticked contact needs an email address."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={saving} className="w-full sm:w-auto">
            {saving ? 'Saving…' : contact ? 'Save contact' : 'Add contact'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4 py-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        noValidate
      >
        <Field id="contact-name" label="Name" required error={errors.name?.message}>
          {(aria) => (
            <Input {...aria} placeholder="Marcus Webb" autoComplete="off" {...register('name')} />
          )}
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id="contact-email" label="Email" error={errors.email?.message}>
            {(aria) => (
              <Input
                {...aria}
                type="email"
                inputMode="email"
                placeholder="ap@company.com.au"
                autoComplete="off"
                {...register('email')}
              />
            )}
          </Field>
          <Field id="contact-mobile" label="Mobile" error={errors.mobile?.message}>
            {(aria) => (
              <Input
                {...aria}
                type="tel"
                inputMode="tel"
                placeholder="0412 345 678"
                autoComplete="off"
                {...register('mobile')}
              />
            )}
          </Field>
        </div>

        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">Emails they get</legend>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3">
            <Checkbox id="contact-invoices" className="mt-0.5" {...register('receivesInvoices')} />
            <span>
              <span className="block text-sm font-medium">Invoices</span>
              <span className="block text-xs text-muted-foreground">
                Every invoice for this customer, with the PDF attached.
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3">
            <Checkbox
              id="contact-pickups"
              className="mt-0.5"
              {...register('receivesPickupEmails')}
            />
            <span>
              <span className="block text-sm font-medium">Pickup emails</span>
              <span className="block text-xs text-muted-foreground">
                A copy of every pickup email: booked, on the way, completed, date moved, cancelled,
                futile and extra charges. The site contact on the job gets them too.
              </span>
            </span>
          </label>
        </fieldset>
      </form>
    </Dialog>
  );
}

function whatTheyGet(draft: ContactDraft): string {
  if (draft.receivesInvoices && draft.receivesPickupEmails) {
    return 'They get the invoices and a copy of every pickup email.';
  }
  if (draft.receivesInvoices) return 'They get the invoices.';
  if (draft.receivesPickupEmails) return 'They get a copy of every pickup email.';
  return 'They are on file, and get no emails until you tick one.';
}
