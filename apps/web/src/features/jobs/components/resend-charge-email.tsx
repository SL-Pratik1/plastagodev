import { Button, Spinner, useToast } from '@plastago/ui';
import { MailIcon } from 'lucide-react';
import { describeError } from '@/lib/error-message';
import { useResendChargeEmail } from '../queries';

/** "Resend email" — the customer is emailed once on approval; this sends it again. */
export function ResendChargeEmailButton({ jobId, chargeId }: { jobId: string; chargeId: string }) {
  const toast = useToast();
  const resend = useResendChargeEmail();

  const send = async () => {
    try {
      const result = await resend.mutateAsync({ jobId, chargeId });
      if (result.sent) {
        toast.success('Email sent again', result.to ? `To ${result.to}.` : undefined);
      } else {
        toast.error('The email was not sent', result.detail ?? undefined);
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Button
      size="sm"
      variant="outline"
      className="mt-1.5"
      disabled={resend.isPending}
      onClick={() => void send()}
    >
      {resend.isPending ? <Spinner className="text-current" /> : <MailIcon aria-hidden />}
      Resend email
    </Button>
  );
}
