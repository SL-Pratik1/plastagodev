/**
 * The photo checklist's rules (7 Dec): "site closed photo or cars still
 * on-site photo, not both."
 *
 * `unmetPhotoRules` is the ONE reading of the checklist — the driver's Complete
 * button, the Photos screen and the invoicing hold all ask it — so every
 * combination of the leaving-site pair is pinned here against the real
 * protocol, not a copy of it.
 */
import {
  RequiredPhotoSchema,
  slotsInGroup,
  unmetPhotoRules,
  type PhotoRuleSlot,
} from '@plastago/shared';
import { describe, expect, it } from 'vitest';
import { REQUIRED_PHOTOS } from '../src/domains/jobs/photo-protocol.js';

const ALWAYS = ['front-of-site', 'pile-before', 'pile-after'];

describe('the photo protocol, as sent to the phone', () => {
  it('matches the RequiredPhoto contract, oneOfGroup included on every slot', () => {
    for (const slot of REQUIRED_PHOTOS) {
      expect(RequiredPhotoSchema.parse(slot)).toEqual(slot);
      expect(slot).toHaveProperty('oneOfGroup');
    }
  });

  it('makes Site closed and Cars on site one group, neither required on its own', () => {
    expect(
      REQUIRED_PHOTOS.map(({ key, required, oneOfGroup }) => ({ key, required, oneOfGroup })),
    ).toEqual([
      { key: 'front-of-site', required: true, oneOfGroup: null },
      { key: 'pile-before', required: true, oneOfGroup: null },
      { key: 'pile-after', required: true, oneOfGroup: null },
      { key: 'site-closed', required: false, oneOfGroup: 'leaving-site' },
      { key: 'cars-on-site', required: false, oneOfGroup: 'leaving-site' },
    ]);
  });

  it('never blocks a phone that only reads `required` once the three fixed shots are in', () => {
    // An app build older than `oneOfGroup`: the group is invisible to it, and
    // must never be the reason it cannot finish a job.
    const oldPhoneSees = REQUIRED_PHOTOS.filter((slot) => slot.required).map((slot) => slot.key);
    expect(oldPhoneSees).toEqual(ALWAYS);
  });
});

describe('unmetPhotoRules', () => {
  it('lists every rule, in checklist order, when nothing has been taken', () => {
    expect(unmetPhotoRules(REQUIRED_PHOTOS, [])).toEqual([
      { kind: 'slot', key: 'front-of-site', label: 'Front of site', slotKeys: ['front-of-site'] },
      { kind: 'slot', key: 'pile-before', label: 'Pile before', slotKeys: ['pile-before'] },
      { kind: 'slot', key: 'pile-after', label: 'Pile after', slotKeys: ['pile-after'] },
      {
        kind: 'one-of',
        key: 'leaving-site',
        label: 'Site closed or Cars on site',
        slotKeys: ['site-closed', 'cars-on-site'],
      },
    ]);
  });

  it('is met by Site closed alone', () => {
    expect(unmetPhotoRules(REQUIRED_PHOTOS, [...ALWAYS, 'site-closed'])).toEqual([]);
  });

  it('is met by Cars on site alone — no Site closed needed', () => {
    expect(unmetPhotoRules(REQUIRED_PHOTOS, [...ALWAYS, 'cars-on-site'])).toEqual([]);
  });

  it('is met by both, without complaint', () => {
    expect(unmetPhotoRules(REQUIRED_PHOTOS, [...ALWAYS, 'site-closed', 'cars-on-site'])).toEqual(
      [],
    );
  });

  it('asks for the pair as ONE photo when neither is taken', () => {
    const unmet = unmetPhotoRules(REQUIRED_PHOTOS, ALWAYS);
    expect(unmet).toHaveLength(1);
    expect(unmet[0]).toMatchObject({ kind: 'one-of', label: 'Site closed or Cars on site' });
  });

  it('still asks for a missing fixed shot, whichever of the pair is in', () => {
    for (const leaving of ['site-closed', 'cars-on-site']) {
      const unmet = unmetPhotoRules(REQUIRED_PHOTOS, ['front-of-site', 'pile-after', leaving]);
      expect(unmet.map((rule) => rule.label)).toEqual(['Pile before']);
    }
  });

  it('reports a missing fixed shot AND the pair together', () => {
    expect(
      unmetPhotoRules(REQUIRED_PHOTOS, ['front-of-site', 'pile-before']).map((rule) => rule.label),
    ).toEqual(['Pile after', 'Site closed or Cars on site']);
  });

  it('ignores slots it does not know — extras and exception evidence fill nothing', () => {
    expect(unmetPhotoRules(REQUIRED_PHOTOS, [...ALWAYS, 'futile', 'contamination'])).toHaveLength(
      1,
    );
  });

  it('takes any iterable of filled slots, duplicates included', () => {
    const filled = new Set([...ALWAYS, 'cars-on-site', 'cars-on-site']);
    expect(unmetPhotoRules(REQUIRED_PHOTOS, filled)).toEqual([]);
  });

  it('treats a slot saved before oneOfGroup existed as having no group', () => {
    // A job read from the phone's offline copy, written by the previous API.
    const legacy: PhotoRuleSlot[] = [
      { key: 'site-closed', label: 'Site closed', required: true },
      { key: 'cars-on-site', label: 'Cars on site', required: false },
    ];
    expect(unmetPhotoRules(legacy, []).map((rule) => rule.label)).toEqual(['Site closed']);
    expect(unmetPhotoRules(legacy, ['site-closed'])).toEqual([]);
  });

  it('names a group of three the way a person would', () => {
    const slots: PhotoRuleSlot[] = [
      { key: 'a', label: 'Gate', required: false, oneOfGroup: 'g' },
      { key: 'b', label: 'Fence', required: false, oneOfGroup: 'g' },
      { key: 'c', label: 'Sign', required: false, oneOfGroup: 'g' },
    ];
    expect(unmetPhotoRules(slots, [])).toEqual([
      { kind: 'one-of', key: 'g', label: 'Gate, Fence or Sign', slotKeys: ['a', 'b', 'c'] },
    ]);
  });

  it('lists a group once, where its first slot sits, even when its slots are apart', () => {
    const slots: PhotoRuleSlot[] = [
      { key: 'a', label: 'A', required: false, oneOfGroup: 'g' },
      { key: 'b', label: 'B', required: true, oneOfGroup: null },
      { key: 'c', label: 'C', required: false, oneOfGroup: 'g' },
    ];
    expect(unmetPhotoRules(slots, []).map((rule) => rule.key)).toEqual(['g', 'b']);
    expect(unmetPhotoRules(slots, ['c']).map((rule) => rule.key)).toEqual(['b']);
  });
});

describe('slotsInGroup', () => {
  it('returns the group in checklist order, and nothing for an unknown group', () => {
    expect(slotsInGroup(REQUIRED_PHOTOS, 'leaving-site').map((slot) => slot.key)).toEqual([
      'site-closed',
      'cars-on-site',
    ]);
    expect(slotsInGroup(REQUIRED_PHOTOS, 'nope')).toEqual([]);
  });
});
