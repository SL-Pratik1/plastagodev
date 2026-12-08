import { JobSiteContactUpdateSchema, type JobSiteContactUpdate } from '@plastago/shared';
import { Button, Dialog, Field, Input, useToast } from '@plastago/ui';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { describeError } from '@/lib/error-message';
import { formatMobile } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useSetJobSiteContact } from '../queries';

/**
 * "Edit site contact" on the office job page (Matt, 7 Dec: *"pickup emails to
 * site contacts, with editable recipients"*).
 *
 * The supervisor changes after booking. Every pickup email from now on goes to
 * the person saved here; nothing already sent is sent again. The driver's
 * screen shows the new name and number too.
 */
export function SiteContactDialog({
  job,
  onClose,
}: {
  job: {
    id: string;
    jobNumber: number;
    siteContactName: string | null;
    siteContactMobile: string | null;
    siteContactEmail: string | null;
  };
  onClose: () => void;
}) {
  const toast = useToast();
  const save = useSetJobSiteContact();

  const {
    register,
    handleSubmit,
    formState: { errors },
    setError,
  } = useForm<JobSiteContactUpdate>({
    resolver: zodResolver(JobSiteContactUpdateSchema),
    mode: 'onTouched',
    defaultValues: {
      siteContactName: job.siteContactName ?? '',
      siteContactMobile: job.siteContactMobile ? formatMobile(job.siteContactMobile) : '',
      siteContactEmail: job.siteContactEmail ?? '',
    },
  });

  const submit = handleSubmit(async (contact) => {
    try {
      await save.mutateAsync({ id: job.id, contact });
      const cleared = !contact.siteContactEmail.trim() && !contact.siteContactMobile.trim();
      toast.success(
        `Site contact saved on job #${String(job.jobNumber)}`,
        cleared
          ? 'Pickup emails now go to the customer’s contacts ticked Pickup emails.'
          : 'The next pickup email goes to this person.',
      );
      onClose();
    } catch (caught) {
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          setError(field as keyof JobSiteContactUpdate, { type: 'server', message });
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
      title={`Site contact on job #${String(job.jobNumber)}`}
      description="Pickup emails and texts for this job go to this person from now on. Leave it all blank to send them to the customer’s contacts ticked Pickup emails instead."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={save.isPending}
            className="w-full sm:w-auto"
          >
            {save.isPending ? 'Saving…' : 'Save site contact'}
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
        <Field id="site-contact-name" label="Name" error={errors.siteContactName?.message}>
          {(aria) => (
            <Input
              {...aria}
              placeholder="Dave Smith"
              autoComplete="off"
              {...register('siteContactName')}
            />
          )}
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id="site-contact-mobile" label="Mobile" error={errors.siteContactMobile?.message}>
            {(aria) => (
              <Input
                {...aria}
                type="tel"
                inputMode="tel"
                placeholder="0412 345 678"
                autoComplete="off"
                {...register('siteContactMobile')}
              />
            )}
          </Field>
          <Field id="site-contact-email" label="Email" error={errors.siteContactEmail?.message}>
            {(aria) => (
              <Input
                {...aria}
                type="email"
                inputMode="email"
                placeholder="site@builder.com.au"
                autoComplete="off"
                {...register('siteContactEmail')}
              />
            )}
          </Field>
        </div>
      </form>
    </Dialog>
  );
}
