/**
 * The Pickup Volumes "Download Excel" pictures — Matthew, 1 Dec: "The logo is
 * not coming through… this picture can't be displayed."
 *
 * Excel draws that red-cross box for any picture in the file it cannot read,
 * and ExcelJS files whatever bytes it is handed. So the rule under test: every
 * picture that reaches the workbook is a whole PNG, and anything else is left
 * out cleanly instead of embedded broken.
 *
 * ⚠️ OUTSIDE `src` ON PURPOSE. The web build type-checks all of `src`, and the
 * admin, portal and driver repositories have no API workspace, so `vitest` is
 * not installed there — a test inside `src` would fail their builds. Run it
 * from `apps/web`, with the web Vite config (its aliases and `?inline`):
 *
 *     ../../node_modules/.bin/vitest run tests/pickup-volumes-download.test.ts
 */
import { readFileSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { PickupVolumeReport } from '@plastago/shared';
import { buildPickupVolumesWorkbook } from '@plastago/shared/pickup-volumes-workbook';
import { checkedPng, workbookPictures } from '../src/features/reports/pickup-volumes-download';

/** The wordmark the console serves at `/brand/plastago-wordmark.png`. */
const SERVED_WORDMARK = readFileSync(
  new URL('../public/brand/plastago-wordmark.png', import.meta.url),
);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const dataUrl = (mime: string, bytes: Uint8Array) =>
  `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
const bytesOf = (url: string) => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

/** A whole 1×1 PNG — stands in for a chart the canvas drew. */
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const report: PickupVolumeReport = {
  filters: {
    from: '2026-11-01',
    to: '2026-11-30',
    accountIds: [],
    freightItemIds: [],
    suburb: null,
    zoneId: null,
    driverId: null,
  },
  rows: [
    {
      jobId: '0123456789abcdef01234567',
      jobNumber: 61500,
      customer: 'Test Pty Ltd',
      zone: 'West',
      pickedUpOn: '2026-11-03',
      jobRef: 'PO-1',
      address: '1 Test Street',
      suburb: 'Parramatta',
      areaM2: 12.5,
      weightKg: 120,
    },
  ],
  truncated: false,
  byDay: [{ date: '2026-11-03', jobs: 1, weightKg: 120 }],
  byZone: [{ zoneId: 'west', label: 'West', jobs: 1, weightKg: 120 }],
  totalJobs: 1,
  totalAreaM2: 12.5,
  totalWeightKg: 120,
};

describe('the logo in the downloaded file', () => {
  it('is the wordmark the console serves, byte for byte, as a PNG of its real size', () => {
    const { logo } = workbookPictures(null, null);

    expect(logo).not.toBeNull();
    expect(logo?.extension).toBe('png');
    expect(logo?.width).toBe(900);
    expect(logo?.height).toBe(155);
    // The inlined copy cannot drift from the one in `public/brand`.
    expect(bytesOf(logo?.dataUrl ?? '').equals(SERVED_WORDMARK)).toBe(true);
  });
});

describe('checkedPng', () => {
  it('passes a whole PNG through untouched', () => {
    expect(checkedPng(TINY_PNG)).toEqual({
      dataUrl: TINY_PNG,
      width: 1,
      height: 1,
      extension: 'png',
    });
  });

  it('judges the bytes, not the label — ExcelJS throws the label away', () => {
    const octet = dataUrl('application/octet-stream', SERVED_WORDMARK);
    expect(checkedPng(octet)).toMatchObject({ width: 900, height: 155, extension: 'png' });
  });

  it.each([
    ['nothing', null],
    ['the empty picture a failed canvas hands back', 'data:,'],
    [
      'a web page, as an SPA rewrite answers a missing file',
      dataUrl('text/html', readFileSync(new URL('../index.html', import.meta.url))),
    ],
    [
      'a web page labelled as a PNG',
      dataUrl('image/png', Buffer.from('<!doctype html><html><body>Not Found</body></html>')),
    ],
    ['a GIF', 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'],
    ['a WebP', 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='],
    [
      'a PNG cut off halfway',
      dataUrl('image/png', SERVED_WORDMARK.subarray(0, SERVED_WORDMARK.length / 2)),
    ],
    ['a data URL that is not base64', 'data:image/png,%89PNG'],
    ['base64 with stray characters', TINY_PNG.replace('iVBOR', 'iV BOR')],
    ['not a data URL at all', '/brand/plastago-wordmark.png'],
  ])('rejects %s', (_label, input) => {
    expect(checkedPng(input)).toBeNull();
  });

  it('rejects a PNG that claims no width', () => {
    const flat = Buffer.from(SERVED_WORDMARK);
    flat.writeUInt32BE(0, 16);
    expect(checkedPng(dataUrl('image/png', flat))).toBeNull();
  });
});

describe('the workbook built from those pictures', () => {
  it('holds only real PNGs — a chart that failed becomes its table, never a broken picture', async () => {
    const pictures = workbookPictures(TINY_PNG, 'data:,');
    expect(pictures.zoneChart).toBeNull();

    const bytes = await buildPickupVolumesWorkbook(report, ['Test Pty Ltd'], pictures);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(bytes);

    const media = book.model.media as Array<{ extension: string; buffer: Buffer }>;
    // The logo and the daily chart; the zone chart went in as figures instead.
    expect(media).toHaveLength(2);
    for (const picture of media) {
      expect(picture.extension).toBe('png');
      expect(picture.buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    }
    expect(media[0]?.buffer.equals(SERVED_WORDMARK)).toBe(true);

    const texts: unknown[] = [];
    book.worksheets[0]?.eachRow((row) => {
      row.eachCell((cell) => texts.push(cell.value));
    });
    expect(texts).toContain('Pickup Volume (kgs) by Zone');
  });
});
