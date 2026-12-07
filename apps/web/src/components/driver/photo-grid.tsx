import type { DriverPhoto, RequiredPhoto } from '@plastago/shared';
import { Badge, Button, cn } from '@plastago/ui';
import { CameraIcon, CheckIcon, CloudUploadIcon, ImageIcon, XIcon } from 'lucide-react';
import { useState } from 'react';
import { missingRequiredPhotos, photoChecklist } from '@/components/driver/photo-rules';
import { useStaleUrlRefresh } from '@/lib/use-stale-url-refresh';
import { TIMEZONE_LABEL } from '@/lib/format';

/**
 * The required-photo checklist and what has been taken (M4.5).
 *
 * ── Prompts, not just a camera button ─────────────────────────────────────
 * Matt asked for *"a prompt of what's in the photos that are required, and a
 * space to put in any others"*, and the reason is commercial: the standard set —
 * front of site, pile before, pile after, then site closed or (if it could not
 * be closed) cars on site — is the evidence that defends their charges. A driver
 * who takes ten photos of the wrong things has taken none.
 *
 * ── "One of these", drawn as a choice (7 Dec) ─────────────────────────────
 * Site closed and Cars on site are one-or-the-other, never both. They sit in
 * one box with "or" between them, and once either is taken the other reads
 * "not needed" — a second empty slot drawn like the rest would look like a
 * missing shot, and the driver would take a meaningless photo to clear it.
 *
 * ── Upload state is per photo, not per job ────────────────────────────────
 * A driver can be halfway through a run with four photos synced and six queued.
 * A single job-level "syncing" badge would hide which ones are still only on the
 * phone — and on a phone that is the difference between evidence and nothing.
 */
/**
 * One taken photo, as a thumbnail you can actually look at.
 *
 * ── Why the image matters more than the timestamp ─────────────────────────
 * This row used to be a time chip and a delete button — the driver was told a
 * photo existed and shown nothing. On a checklist whose whole purpose is
 * evidence, a driver cannot tell a good "pile before" from a thumb over the
 * lens without seeing it, and the office approves the charge "by looking at the
 * picture" long after the truck has left. The one chance to notice a useless
 * shot is while still standing on the site.
 *
 * ── The three states, and why none of them is a spinner ───────────────────
 * Sending (no URL yet), visible, and broken. A photo still in the outbox has no
 * signed URL because the object is not there — it shows the cloud icon rather
 * than a placeholder that would imply something is wrong. `onError` covers the
 * narrow case of a URL that expired while the screen sat open: the tile falls
 * back to an icon instead of the browser's broken-image glyph.
 *
 * ── Why the broken state has to be recoverable ────────────────────────────
 * The read URL is signed for fifteen minutes, and a driver keeps this screen
 * open for a great deal longer than that — it is the checklist they work down
 * while loading. So "expired" is not a narrow case at all: it is where the
 * screen spends most of its day.
 *
 * `failed` used to latch. One expired URL and the tile stayed an icon until the
 * app was reloaded, so a driver glancing back at their evidence saw it quietly
 * gone. Now a failure asks the page to refetch the job — which signs fresh URLs
 * — and the flag clears when a new URL arrives.
 */
export function PhotoThumb({
  photo,
  label,
  onRemove,
  onStale,
}: {
  photo: DriverPhoto;
  label: string;
  onRemove: () => void;
  /** Ask the page for fresh signed URLs; see the note on `failed` above. */
  onStale?: (() => void) | undefined;
}) {
  /*
   * ⚠️ Cleared by REMOUNTING, not by an effect.
   *
   * Without a reset the flag survives the very refetch that was supposed to heal
   * it, and the tile stays broken while holding a perfectly good new link. The
   * reset is done by keying this component on `photo.url` where it is rendered:
   * a new URL mounts a new component with a fresh flag. An effect calling
   * `setState` would do the same job by triggering a second render pass, which
   * is what React tells you not to do.
   */
  const [failed, setFailed] = useState(false);

  const takenAt = new Date(photo.takenAt).toLocaleTimeString('en-AU', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    // Sydney time on any phone — the same clock the office and the public photo page use.
    timeZone: TIMEZONE_LABEL,
  });

  return (
    <div className="relative">
      <a
        href={photo.url ?? undefined}
        target="_blank"
        rel="noreferrer"
        // Not a link at all until there is something to open: a dead anchor
        // that does nothing when tapped reads as the app being broken.
        aria-disabled={photo.url === null}
        className={cn(
          'focus-ring block size-20 overflow-hidden rounded-lg border border-border bg-muted',
          photo.url === null && 'pointer-events-none',
        )}
      >
        {photo.url !== null && !failed ? (
          <img
            src={photo.url}
            alt={`${label}, taken at ${takenAt}`}
            loading="lazy"
            className="size-full object-cover"
            onError={() => {
              setFailed(true);
              // Most likely an expired signature, and the only cure is a newly
              // signed URL — which arrives with a fresh read of the job.
              onStale?.();
            }}
          />
        ) : (
          <span className="grid size-full place-items-center text-muted-foreground">
            {photo.uploaded ? (
              <ImageIcon aria-hidden className="size-5" />
            ) : (
              <CloudUploadIcon aria-hidden className="size-5 text-warning" />
            )}
          </span>
        )}
      </a>

      {/*
        Over the image rather than beside it — six thumbnails on a phone is
        already the full width, and the time is context, not a column.
      */}
      <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-1 bg-black/60 px-1 py-0.5 text-[10px] text-white">
        {photo.uploaded ? (
          <CheckIcon aria-hidden className="size-2.5 text-success" />
        ) : (
          <CloudUploadIcon aria-hidden className="size-2.5 text-warning" />
        )}
        <span className="tabular-nums">{takenAt}</span>
      </span>

      <button
        type="button"
        aria-label={`Remove the ${label.toLowerCase()} photo taken at ${takenAt}`}
        // 44px of tappable area on a 24px circle: this sits on a screen used in
        // gloves. The circle stays small so it does not cover the photo; the
        // `before:` box around it is what the thumb actually hits.
        className="focus-ring absolute -top-1.5 -right-1.5 grid size-6 place-items-center rounded-full border border-border bg-card text-muted-foreground shadow-sm before:absolute before:-inset-2.5 before:content-[''] hover:text-destructive"
        onClick={onRemove}
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

/**
 * One slot on the checklist: what to shoot, what has been shot, and the camera
 * button. The frame around it belongs to the caller — a slot of its own draws
 * one, a slot inside a "one of these" group shares the group's.
 */
function ChecklistRow({
  slot,
  taken,
  done,
  tag,
  emphasise,
  busy,
  onCapture,
  onRemove,
  onStale,
}: {
  slot: RequiredPhoto;
  taken: readonly DriverPhoto[];
  done: boolean;
  /** A quiet note beside the label — "only if needed", "not needed". */
  tag: string | null;
  /** A filled Take button: this slot still stands between the driver and Complete. */
  emphasise: boolean;
  busy: boolean;
  onCapture: (slot: string | null, caption: string) => void;
  onRemove: (photoId: string) => void;
  onStale: (() => void) | undefined;
}) {
  return (
    <div className="flex items-start gap-3">
      <span
        aria-hidden
        className={cn(
          'mt-0.5 grid size-6 shrink-0 place-items-center rounded-full',
          done ? 'bg-success text-success-foreground' : 'bg-muted text-muted-foreground',
        )}
      >
        {done ? <CheckIcon className="size-3.5" /> : <ImageIcon className="size-3.5" />}
      </span>

      <div className="min-w-0 flex-1">
        <p className="text-sm leading-tight font-medium">
          {slot.label}
          {tag !== null && (
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">{tag}</span>
          )}
        </p>
        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{slot.hint}</p>

        {taken.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-2">
            {taken.map((photo) => (
              <li key={photo.id}>
                <PhotoThumb
                  key={photo.url ?? photo.id}
                  photo={photo}
                  label={slot.label}
                  onRemove={() => {
                    onRemove(photo.id);
                  }}
                  onStale={onStale}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <Button
        size="sm"
        variant={emphasise ? 'default' : 'outline'}
        className="min-h-11 shrink-0"
        disabled={busy}
        onClick={() => {
          onCapture(slot.key, slot.label);
        }}
      >
        <CameraIcon aria-hidden />
        {done ? 'Another' : 'Take'}
      </Button>
    </div>
  );
}

export interface PhotoGridProps {
  photos: readonly DriverPhoto[];
  required: readonly RequiredPhoto[];
  onCapture: (slot: string | null, caption: string) => void;
  onRemove: (photoId: string) => void;
  /**
   * Called when a thumbnail fails to load, so the page can refetch the job and
   * get freshly signed URLs. See the note on `PhotoThumb`.
   */
  onStale?: (() => void) | undefined;
  busySlot?: string | null;
  disabled?: boolean;
}

export function PhotoGrid({
  photos,
  required,
  onCapture,
  onRemove,
  onStale,
  busySlot,
  disabled = false,
}: PhotoGridProps) {
  const extras = photos.filter((photo) => photo.slot === null);
  // At most one refresh a minute, however many tiles fail — see the hook.
  const requestFreshUrls = useStaleUrlRefresh(onStale);
  // The same rules that block Complete and hold the invoice — never re-derived here.
  const unmet = missingRequiredPhotos(photos, required);

  const row = (slot: RequiredPhoto, tag: string | null, emphasise: boolean) => {
    const taken = photos.filter((photo) => photo.slot === slot.key);
    return (
      <ChecklistRow
        slot={slot}
        taken={taken}
        // Only a photo that reached storage ticks the slot.
        done={taken.some((photo) => photo.uploaded)}
        tag={tag}
        emphasise={emphasise}
        busy={disabled || busySlot === slot.key}
        onCapture={onCapture}
        onRemove={onRemove}
        onStale={requestFreshUrls}
      />
    );
  };

  return (
    <div className="space-y-4">
      <ul className="space-y-2">
        {photoChecklist(required).map((entry) => {
          if (entry.kind === 'slot') {
            const { slot } = entry;
            const done = photos.some((photo) => photo.uploaded && photo.slot === slot.key);
            return (
              <li
                key={slot.key}
                className={cn(
                  'rounded-xl border p-3',
                  done ? 'border-success/40 bg-success/5' : 'border-border',
                )}
              >
                {row(slot, slot.required ? null : 'only if needed', !done)}
              </li>
            );
          }

          // Met as soon as ANY one of its slots has a photo that reached storage.
          const met = !unmet.some((rule) => rule.kind === 'one-of' && rule.key === entry.group);
          const count = entry.slots.length === 2 ? 'two' : String(entry.slots.length);

          return (
            <li
              key={`group:${entry.group}`}
              className={cn(
                'rounded-xl border p-3',
                met ? 'border-success/40 bg-success/5' : 'border-border',
              )}
            >
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {met ? 'Done: only one of these is needed' : `Take one of these ${count}`}
              </p>
              <div className="space-y-2">
                {entry.slots.map((slot, index) => {
                  const done = photos.some((photo) => photo.uploaded && photo.slot === slot.key);
                  // Once the group is met, an empty slot in it is a choice not
                  // taken — not a missing shot — so it must not look like one.
                  const spare = met && !done;
                  return (
                    <div key={slot.key}>
                      {index > 0 && (
                        <p className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground uppercase">
                          <span aria-hidden className="h-px flex-1 bg-border" />
                          or
                          <span aria-hidden className="h-px flex-1 bg-border" />
                        </p>
                      )}
                      {row(slot, spare ? 'not needed' : null, !met)}
                    </div>
                  );
                })}
              </div>
            </li>
          );
        })}
      </ul>

      <div className="rounded-xl border border-border p-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium">Anything else</p>
            <p className="text-xs text-muted-foreground">
              Damage, access problems, whatever you want on the record. No limit.
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0"
            disabled={disabled || busySlot === 'extra'}
            onClick={() => {
              onCapture(null, 'Extra photo');
            }}
          >
            <CameraIcon aria-hidden />
            Take
          </Button>
        </div>

        {extras.length > 0 && (
          <div className="mt-3 space-y-2">
            <Badge variant="secondary">
              {extras.length} extra photo{extras.length === 1 ? '' : 's'}
            </Badge>
            <ul className="flex flex-wrap gap-2">
              {extras.map((photo) => (
                <li key={photo.id}>
                  <PhotoThumb
                    key={photo.url ?? photo.id}
                    photo={photo}
                    label={photo.caption}
                    onRemove={() => {
                      onRemove(photo.id);
                    }}
                    onStale={requestFreshUrls}
                  />
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
