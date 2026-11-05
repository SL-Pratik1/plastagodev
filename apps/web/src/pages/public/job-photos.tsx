import { Card, ErrorState, Skeleton } from '@plastago/ui';
import { CameraIcon } from 'lucide-react';
import { useParams } from 'react-router';
import { BrandMark } from '@/components/brand/brand-mark';
import { usePublicJobPhotos } from '@/features/public-photos/queries';
import { describeError } from '@/lib/error-message';
import { formatDate, formatDateTime } from '@/lib/format';
import { isServiceError } from '@/services/service-error';

/**
 * The public photo page — "Photos for this job are available at: …", printed
 * on every invoice (Matt, 2 Nov).
 *
 * ── Who opens this ─────────────────────────────────────────────────────────
 * Whoever the invoice reached: a builder's accounts clerk, a site manager it
 * was forwarded to — people with no login, often on a phone. So there is no
 * shell, no navigation and no sign-in: the brand, the job, and its photos.
 * Every photo opens full size in a new tab, which is how they are checked.
 *
 * Deliberately shows less than the portal: no driver name, no GPS position.
 */
export function PublicJobPhotosPage() {
  const { token = '' } = useParams();
  const { data, error, isPending, refetch } = usePublicJobPhotos(token);

  if (error) {
    // A bad or retired link is the expected failure here — say so plainly, with no "try again".
    const invalid = isServiceError(error) && error.code === 'NOT_FOUND';
    const described = describeError(error);
    return (
      <Shell>
        <Card className="mx-auto max-w-lg">
          <ErrorState
            title={invalid ? 'This photo link is not valid' : described.title}
            description={
              invalid
                ? 'Check the link on your invoice, or ask the office for a new one.'
                : described.detail
            }
            onRetry={invalid ? undefined : () => void refetch()}
          />
        </Card>
      </Shell>
    );
  }

  if (isPending) {
    return (
      <Shell>
        <Skeleton className="h-6 w-56" />
        <Skeleton className="mt-3 h-4 w-80" />
        <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((key) => (
            <Skeleton key={key} className="aspect-[4/3] w-full rounded-lg" />
          ))}
        </div>
      </Shell>
    );
  }

  return (
    <Shell
      header={
        data.brand.logoUrl ? (
          <img
            src={data.brand.logoUrl}
            alt={data.brand.name}
            className="h-10 w-auto max-w-[240px] object-contain"
          />
        ) : (
          <span className="text-xl font-bold" style={{ color: data.brand.colour }}>
            {data.brand.name}
          </span>
        )
      }
    >
      <h1 className="text-xl font-semibold">Collection photos · Job #{data.jobNumber}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {data.siteAddress}
        {data.collectedOn && <> · Collected {formatDate(data.collectedOn)}</>}
      </p>

      {data.photos.length === 0 ? (
        <Card className="mt-6 flex flex-col items-center gap-2 p-10 text-center">
          <CameraIcon className="size-8 text-muted-foreground/60" aria-hidden />
          <p className="font-medium">No photos for this job yet</p>
          <p className="text-sm text-muted-foreground">
            They appear here once the driver’s photos have uploaded.
          </p>
        </Card>
      ) : (
        <ul className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {data.photos.map((photo) => (
            <li key={photo.url} className="overflow-hidden rounded-lg border border-border bg-card">
              <a
                href={photo.url}
                target="_blank"
                rel="noopener noreferrer"
                className="block focus-visible:outline-2 focus-visible:outline-offset-2"
                aria-label={`Open ${photo.caption} full size`}
              >
                <img
                  src={photo.url}
                  alt={photo.caption}
                  loading="lazy"
                  className="aspect-[4/3] w-full bg-muted object-cover"
                />
              </a>
              <div className="px-3 py-2">
                <p className="text-sm font-medium">{photo.caption}</p>
                <p className="text-xs text-muted-foreground">{formatDateTime(photo.takenAt)}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Shell>
  );
}

/** The page frame: the brand at the top, the content, and the time zone at the foot. */
function Shell({ header, children }: { header?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex h-16 w-full max-w-5xl items-center px-4">
          {header ?? <BrandMark className="h-6" />}
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6">{children}</main>
      <footer className="py-4 text-center text-xs text-muted-foreground">
        All times Australia/Sydney
      </footer>
    </div>
  );
}
