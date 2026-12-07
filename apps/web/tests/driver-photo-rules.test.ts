/**
 * The driver app's reading of the photo checklist (7 Dec): "site closed photo
 * or cars still on-site photo, not both."
 *
 * Pins what the Complete button and the Photos screen see: Cars on site alone
 * unblocks Complete, neither blocks it as ONE missing item, and only a photo
 * that reached storage counts.
 *
 * ⚠️ OUTSIDE `src` ON PURPOSE — see `pickup-volumes-download.test.ts`. Run it
 * from `apps/web`:
 *
 *     ../../node_modules/.bin/vitest run tests/driver-photo-rules.test.ts
 */
import type { DriverPhoto, RequiredPhoto } from '@plastago/shared';
import { describe, expect, it } from 'vitest';
import {
  filledPhotoSlots,
  missingRequiredPhotos,
  photoChecklist,
} from '../src/components/driver/photo-rules';

/** The protocol the API sends — `REQUIRED_PHOTOS` in photo-protocol.ts. */
const REQUIRED: RequiredPhoto[] = [
  { key: 'front-of-site', label: 'Front of site', hint: '', required: true, oneOfGroup: null },
  { key: 'pile-before', label: 'Pile before', hint: '', required: true, oneOfGroup: null },
  { key: 'pile-after', label: 'Pile after', hint: '', required: true, oneOfGroup: null },
  {
    key: 'site-closed',
    label: 'Site closed',
    hint: '',
    required: false,
    oneOfGroup: 'leaving-site',
  },
  {
    key: 'cars-on-site',
    label: 'Cars on site',
    hint: '',
    required: false,
    oneOfGroup: 'leaving-site',
  },
];

let nextId = 0;
function photo(slot: string | null, uploaded = true): DriverPhoto {
  nextId += 1;
  return {
    id: `p${String(nextId)}`,
    slot,
    caption: slot ?? 'Extra photo',
    takenAt: '2026-12-07T01:00:00.000Z',
    latitude: null,
    longitude: null,
    uploaded,
    url: uploaded ? `https://example.test/${String(nextId)}.jpg` : null,
  };
}

const fixedShots = () => [photo('front-of-site'), photo('pile-before'), photo('pile-after')];
const labels = (photos: DriverPhoto[]) =>
  missingRequiredPhotos(photos, REQUIRED).map((rule) => rule.label);

describe('missingRequiredPhotos', () => {
  it('asks for the leaving-site pair as ONE item', () => {
    expect(labels([])).toEqual([
      'Front of site',
      'Pile before',
      'Pile after',
      'Site closed or Cars on site',
    ]);
  });

  it('unblocks Complete with Site closed', () => {
    expect(labels([...fixedShots(), photo('site-closed')])).toEqual([]);
  });

  it('unblocks Complete with Cars on site and no Site closed', () => {
    expect(labels([...fixedShots(), photo('cars-on-site')])).toEqual([]);
  });

  it('unblocks Complete with both', () => {
    expect(labels([...fixedShots(), photo('site-closed'), photo('cars-on-site')])).toEqual([]);
  });

  it('blocks Complete while neither is in', () => {
    expect(labels(fixedShots())).toEqual(['Site closed or Cars on site']);
  });

  it('does not count a photo whose upload never finished', () => {
    expect(labels([...fixedShots(), photo('cars-on-site', false)])).toEqual([
      'Site closed or Cars on site',
    ]);
    expect(
      labels([
        photo('front-of-site', false),
        photo('pile-before'),
        photo('pile-after'),
        photo('site-closed'),
      ]),
    ).toEqual(['Front of site']);
  });

  it('is not met by an extra or an exception report’s evidence', () => {
    expect(labels([...fixedShots(), photo(null), photo('futile'), photo('contamination')])).toEqual(
      ['Site closed or Cars on site'],
    );
  });
});

describe('filledPhotoSlots', () => {
  it('lists the slot of every uploaded photo, and skips extras and pending uploads', () => {
    expect(
      filledPhotoSlots([photo('pile-before'), photo(null), photo('pile-after', false)]),
    ).toEqual(['pile-before']);
  });
});

describe('photoChecklist', () => {
  it('draws Site closed and Cars on site together as one choice', () => {
    expect(
      photoChecklist(REQUIRED).map((entry) =>
        entry.kind === 'slot' ? entry.slot.key : entry.slots.map((slot) => slot.key),
      ),
    ).toEqual(['front-of-site', 'pile-before', 'pile-after', ['site-closed', 'cars-on-site']]);
  });

  it('draws a job saved before oneOfGroup existed slot by slot', () => {
    const legacy = REQUIRED.map(({ oneOfGroup: _ignored, ...slot }) => slot) as RequiredPhoto[];
    expect(photoChecklist(legacy).every((entry) => entry.kind === 'slot')).toBe(true);
  });
});
