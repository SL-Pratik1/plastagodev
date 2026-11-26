import { Button, Spinner, buttonVariants, useToast } from '@plastago/ui';
import { CopyIcon, ExternalLinkIcon } from 'lucide-react';
import { useJobPublicLink } from '../queries';

/**
 * The job's public link on the job card (Matt, 16 Nov: "Show public job link
 * in job card") — the page with the site and the photos, which anyone holding
 * the link can open. The same link the invoice prints.
 */
export function PublicJobLinkRow({ jobId }: { jobId: string }) {
  const toast = useToast();
  const link = useJobPublicLink(jobId);

  if (link.isPending) return <Spinner label="Getting the link" />;
  if (link.isError) {
    return (
      <span className="text-muted-foreground">The link could not be loaded — reload the page.</span>
    );
  }

  const url = link.data.url;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success('Link copied', 'Anyone with this link can see the job’s site and photos.');
    } catch {
      // No clipboard (an old browser, or permission refused): the link is on screen to copy by hand.
      toast.error('Could not copy', 'Select the link and copy it instead.');
    }
  };

  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 font-mono text-xs break-all select-all">{url}</span>
      <span className="flex gap-1">
        <Button size="sm" variant="outline" onClick={() => void copy()}>
          <CopyIcon aria-hidden />
          Copy
        </Button>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonVariants({ size: 'sm', variant: 'ghost' })}
        >
          <ExternalLinkIcon aria-hidden />
          Open
        </a>
      </span>
    </span>
  );
}
