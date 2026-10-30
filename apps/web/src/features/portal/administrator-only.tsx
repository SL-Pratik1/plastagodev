import { buttonVariants, EmptyState } from '@plastago/ui';
import { UserCogIcon } from 'lucide-react';
import { Link } from 'react-router';

/**
 * What a site supervisor sees on a screen only their company's administrator
 * can act on — the company details and the terms.
 *
 * Those two screens sit outside the portal's capability guards on purpose (an
 * account waiting on its terms must be able to reach them), so a supervisor
 * could open them and got the raw "Your role does not allow that" error from
 * the data request underneath.
 */
export function AdministratorOnly({ what }: { what: string }) {
  return (
    <EmptyState
      icon={UserCogIcon}
      title="Your administrator looks after this"
      description={`${what} are handled by your company's PlastaGo administrator. There is nothing for you to do here.`}
      action={
        <Link to="/portal" className={buttonVariants({ variant: 'outline' })}>
          Back to the portal
        </Link>
      }
    />
  );
}
