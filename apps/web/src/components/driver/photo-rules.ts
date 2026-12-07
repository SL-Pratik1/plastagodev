import {
  photoPurpose,
  slotsInGroup,
  unmetPhotoRules,
  type DriverPhoto,
  type RequiredPhoto,
  type UnmetPhotoRule,
} from '@plastago/shared';

/**
 * The photos of the pickup itself — the checklist shots and their extras —
 * without either exception report's evidence.
 *
 * The Photos screen showed every photo on the job, so a locked gate shot for
 * could-not-collect sat under "anything else" beside the pile-before shot.
 * Each report keeps its own photos now; see `photoPurpose`.
 */
export function jobPhotos(photos: readonly DriverPhoto[]): DriverPhoto[] {
  return photos.filter((photo) => photoPurpose(photo) === 'job');
}

/**
 * The photos taken as evidence for one exception report, and nothing else —
 * only those that reached storage. A failed upload is not evidence.
 */
export function evidencePhotos(
  photos: readonly DriverPhoto[],
  report: 'futile' | 'contamination',
): DriverPhoto[] {
  return photos.filter((photo) => photo.uploaded && photoPurpose(photo) === report);
}

/**
 * The slot keys a photo really fills — only those whose bytes reached storage.
 *
 * ⚠️ A photo whose upload failed used to tick its slot and unlock Complete,
 * with nothing behind the tick.
 */
export function filledPhotoSlots(photos: readonly DriverPhoto[]): string[] {
  return photos.flatMap((photo) => (photo.uploaded && photo.slot !== null ? [photo.slot] : []));
}

/**
 * Which photo rules are still unmet (M4.5) — a single required slot, or a
 * "one of these" group such as Site closed or Cars on site (7 Dec).
 *
 * ── Why this is its own module ────────────────────────────────────────────
 * Two consumers need the same answer — the photo grid draws the checklist from
 * it and the job screen blocks completion on it — and fast refresh only works in
 * a module that exports components and nothing else. A helper living beside the
 * grid would have quietly disabled HMR for every screen that imports it.
 *
 * The rules themselves are `unmetPhotoRules` in `@plastago/shared`, the same
 * function the API uses to hold a job's invoice back — so the phone can never
 * call a job photographed that billing then holds for a missing shot.
 *
 * A group asks for ONE photo, never all of them. A driver who could not close
 * the site takes Cars on site and is done; asking for Site closed as well would
 * train drivers to take a meaningless photo to get past the guard — worse than
 * not asking, because it devalues the whole evidence set.
 */
export function missingRequiredPhotos(
  photos: readonly DriverPhoto[],
  required: readonly RequiredPhoto[],
): UnmetPhotoRule[] {
  return unmetPhotoRules(required, filledPhotoSlots(photos));
}

/** One entry on the checklist: a slot of its own, or a "one of these" group. */
export type PhotoChecklistEntry =
  { kind: 'slot'; slot: RequiredPhoto } | { kind: 'one-of'; group: string; slots: RequiredPhoto[] };

/**
 * The checklist as the Photos screen draws it: every slot in a `oneOfGroup`
 * gathered into one entry where the group's first slot sits, so Site closed
 * and Cars on site appear side by side as a choice rather than as two more
 * shots to take.
 */
export function photoChecklist(required: readonly RequiredPhoto[]): PhotoChecklistEntry[] {
  const entries: PhotoChecklistEntry[] = [];
  const groupsSeen = new Set<string>();

  for (const slot of required) {
    // `??` — a job saved on the phone before the field existed has no group.
    const group = slot.oneOfGroup ?? null;
    if (group === null) {
      entries.push({ kind: 'slot', slot });
      continue;
    }
    if (groupsSeen.has(group)) continue;
    groupsSeen.add(group);
    entries.push({ kind: 'one-of', group, slots: slotsInGroup(required, group) });
  }

  return entries;
}
