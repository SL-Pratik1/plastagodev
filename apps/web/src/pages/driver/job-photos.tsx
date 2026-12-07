import { Alert, ErrorState, Skeleton, buttonVariants, useToast } from '@plastago/ui';
import { CheckCircle2Icon } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { useState } from 'react';
import { PhotoGrid } from '@/components/driver/photo-grid';
import { jobPhotos, missingRequiredPhotos } from '@/components/driver/photo-rules';
import { currentPosition } from '@/lib/geolocation';
import { photoUploadFailure } from '@/features/driver/photo-upload-error';
import { useAddPhoto, useDriverJob, useRemovePhoto } from '@/features/driver/queries';

/**
 * Photo capture (M4.5 · F7, F14, W28, W34).
 *
 * ── Their protocol, prompted rather than remembered ───────────────────────
 * Front of site · pile before · pile after · then site closed, or cars on site
 * instead if it could not be closed — one of the two, not both (7 Dec).
 * Typically ten photos a job, sometimes twenty, and no
 * limit — Matt was explicit. The last shot is pure commercial defence: *"we get
 * blamed for leaving everything open, so we take evidential proof that this
 * person was still here when we left."*
 *
 * ── The camera, and what stands in for it here ────────────────────────────
 * A real capture uses `<input type="file" capture="environment">` so the phone
 * opens the camera directly rather than a file browser. That input is here and
 * wired; on a desktop it falls back to a file picker, and with nothing selected
 * the demo records a placeholder so the queueing and upload states can still be
 * exercised. The bytes are irrelevant to everything this screen is testing.
 */
export function DriverJobPhotosPage() {
  const { jobId } = useParams();
  const toast = useToast();
  const { data: job, error, isPending, refetch } = useDriverJob(jobId);

  const addPhoto = useAddPhoto();
  const removePhoto = useRemovePhoto();
  const [busySlot, setBusySlot] = useState<string | null>(null);

  if (error) {
    return (
      <ErrorState
        title="Could not open this job"
        description="Go back to your run and try again."
        onRetry={() => void refetch()}
      />
    );
  }

  if (isPending || !job) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  const capture = (slot: string | null, caption: string) => {
    /*
     * A real file input, created on demand.
     *
     * `capture="environment"` is what makes a phone open the rear camera instead
     * of a photo library — the difference between one tap and four. Created here
     * rather than rendered because there is one per slot and a hidden input per
     * row would be six inputs the driver can tab into by accident.
     */
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.capture = 'environment';

    const submit = async (blob: Blob) => {
      setBusySlot(slot ?? 'extra');
      try {
        /*
         * Asked for after the shot, never before it.
         *
         * `currentPosition` settles within its own timeout, so the worst case
         * is a short wait and a null — a photo is never held back for a fix,
         * and in a half-built house there often is not one. The coordinates are
         * evidence when the phone can give them and absent when it cannot.
         */
        const position = await currentPosition();

        await addPhoto.mutateAsync({ jobId: job.jobId, slot, caption, blob, position });
        /*
         * ⚠️ "Saved on this phone, uploads when you have signal" is what every
         * other driver write can honestly say, and it is the one thing this one
         * cannot. Photos do not go through the outbox: `addPhoto` presigns,
         * PUTs the bytes to storage and only then resolves, so by the time this
         * line runs the photo is already off the phone. Telling a driver with
         * full signal that their evidence is sitting in a queue invites them to
         * go back and retake it.
         */
        toast.success('Photo uploaded');
      } catch (error) {
        toast.error('Could not upload that photo', photoUploadFailure(error));
      } finally {
        setBusySlot(null);
      }
    };

    /*
     * Only a file the driver actually chose.
     *
     * This used to fall back to a stub blob — on `change` with no file, and
     * again on a 400ms timer after `click()` — so the demo could show the flow
     * without a camera. On a phone that timer ALWAYS wins: the camera app takes
     * seconds to open, and 400ms later a 22-byte text file has already been
     * filed as the evidence photo. The guard below then counts it, the office
     * approves the charge "by looking at the picture", and the picture is not an
     * image of anything.
     *
     * Cancelling the picker now does nothing at all, which is the honest
     * outcome — the driver is asked again for the photo, rather than handed a
     * receipt for one that does not exist.
     */
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void submit(file);
    });
    input.click();
  };

  const remove = async (photoId: string) => {
    try {
      await removePhoto.mutateAsync({ jobId: job.jobId, photoId });
      toast.success('Photo removed');
    } catch {
      toast.error('Could not remove that photo');
    }
  };

  const missing = missingRequiredPhotos(job.photos, job.requiredPhotos);

  /*
   * The pickup's own photos. The could-not-collect and contamination screens
   * keep their evidence to themselves — it used to appear here under "anything
   * else", where it read as a stray extra and could be deleted from the one
   * screen the report's author never looks at again.
   */
  const photos = jobPhotos(job.photos);

  return (
    <div className="space-y-4">
      <Link
        to={`/driver/jobs/${job.jobId}`}
        className="focus-ring -my-3 inline-flex min-h-11 items-center rounded text-sm text-muted-foreground underline-offset-4"
      >
        ← Job #{job.jobNumber}
      </Link>

      <header>
        <h1 className="font-display text-lg font-semibold tracking-tight">Photos</h1>
        <p className="text-sm text-muted-foreground">
          {photos.filter((photo) => photo.uploaded).length} taken. These are what defend the
          charges, so the standard shots are listed rather than left to memory.
        </p>
      </header>

      {missing.length === 0 ? (
        <Alert variant="success" title="All the required shots are done">
          Anything else you take is extra and always welcome.
        </Alert>
      ) : (
        <Alert variant="warning" title={`${String(missing.length)} still needed`}>
          {/* A group reads as one item: "Site closed or Cars on site". */}
          {missing.map((rule) => rule.label).join(', ')}
        </Alert>
      )}

      <PhotoGrid
        photos={photos}
        required={job.requiredPhotos}
        onCapture={capture}
        onRemove={(photoId) => void remove(photoId)}
        /*
         * A thumbnail that will not load has almost certainly outlived its
         * signature — this screen stays open far longer than the fifteen minutes
         * a read URL is signed for. Refetching the job signs new ones, and the
         * tiles heal themselves rather than leaving the driver looking at grey
         * boxes where their evidence used to be.
         */
        onStale={() => void refetch()}
        busySlot={busySlot}
      />

      <Link
        to={`/driver/jobs/${job.jobId}`}
        className={`${buttonVariants({ size: 'lg' })} min-h-14 w-full`}
      >
        <CheckCircle2Icon aria-hidden />
        Back to the job
      </Link>
    </div>
  );
}
