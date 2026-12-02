/**
 * The Pickup Volumes sheet laid out as Matthew's sample (1 Dec): *"Things
 * should be more lined up… I actually prefer the other layout… The appearance
 * within the cells should be merged and centered… For the graph, size it down
 * a little and ensure branding shows up."*
 *
 * Pins what makes it his layout, so it cannot drift back: A4 upright, fitted
 * to the width; the title merged and centred over Customer…Address with the
 * logo inside its own box on the right; Arial; "Site Data" centred in a box;
 * a full grid with centred headings; m² and kg as numbers on the right; no
 * filter buttons; and each chart pinned to its own row, so it never overlaps
 * the next.
 *
 * Outside `src` for the reason given in `pickup-volumes-download.test.ts`. Run
 * from `apps/web`:
 *
 *     ../../node_modules/.bin/vitest run tests/pickup-volumes-layout.test.ts
 */
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { PickupVolumeReport } from '@plastago/shared';
import {
  buildPickupVolumesWorkbook,
  CHART_HEIGHT_PX,
} from '@plastago/shared/pickup-volumes-workbook';
import { workbookPictures } from '../src/features/reports/pickup-volumes-download';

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
      customer: 'Clarendon Homes (NSW) Pty Ltd',
      zone: 'Newcastle',
      pickedUpOn: '2026-11-03',
      jobRef: '29917622/097',
      address: 'Lot 534 (#215) North Macquarie Road',
      suburb: 'Minmi',
      areaM2: 1059.4,
      weightKg: 616,
    },
  ],
  truncated: false,
  byDay: [{ date: '2026-11-03', jobs: 1, weightKg: 616 }],
  byZone: [{ zoneId: 'newcastle', label: 'Newcastle', jobs: 1, weightKg: 616 }],
  totalJobs: 1,
  totalAreaM2: 1059.4,
  totalWeightKg: 616,
};

async function sheetOf(pictures: { dailyChart: string | null; zoneChart: string | null }) {
  const { logo } = workbookPictures(null, null);
  const bytes = await buildPickupVolumesWorkbook(report, [], { ...pictures, logo });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const sheet = workbook.getWorksheet('Pickup volumes');
  if (!sheet) throw new Error('no sheet');
  return sheet;
}

/** The row a cell holding exactly this text sits on. */
function rowOf(sheet: ExcelJS.Worksheet, text: string): number {
  let found = 0;
  sheet.eachRow((row, number) => {
    row.eachCell((cell) => {
      if (found === 0 && cell.value === text) found = number;
    });
  });
  if (found === 0) throw new Error(`"${text}" is not on the sheet`);
  return found;
}

describe('the pickup volumes sheet, laid out as Matthew’s sample', () => {
  it('prints on A4 upright, fitted to one page wide, as his does', async () => {
    const sheet = await sheetOf({ dailyChart: TINY_PNG, zoneChart: TINY_PNG });

    expect(sheet.pageSetup).toMatchObject({
      paperSize: 9,
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
    });
  });

  it('merges and centres the heading, with the logo inside its own box on the right', async () => {
    const sheet = await sheetOf({ dailyChart: TINY_PNG, zoneChart: TINY_PNG });
    const merges = (sheet.model as { merges: string[] }).merges;

    expect(merges).toEqual(expect.arrayContaining(['A1:E1', 'F1:H1', 'A2:E2', 'F2:H2']));
    const title = sheet.getCell('A1');
    expect(title.value).toBe('Monthly Pickup Volumes');
    expect(title.alignment).toMatchObject({ horizontal: 'center', vertical: 'middle' });
    expect(title.font).toMatchObject({ name: 'Arial', bold: true, size: 20 });
    expect(sheet.getCell('F2').value).toBe('Leading the way in plasterboard recycling.');

    const logo = sheet.getImages().find((image) => image.range.tl.nativeRow === 0);
    expect(logo?.range.tl.nativeCol).toBe(5); // F
    expect(logo?.range.ext?.height).toBeGreaterThan(30); // larger than the old 34px strip's 26pt
  });

  it('pins each chart to its own row, so one never covers the next', async () => {
    const sheet = await sheetOf({ dailyChart: TINY_PNG, zoneChart: TINY_PNG });
    const charts = sheet.getImages().filter((image) => image.range.tl.nativeRow > 0);

    expect(charts).toHaveLength(2);
    for (const chart of charts) {
      const top = chart.range.tl.nativeRow;
      // Corner to corner over A…H of one row, as his sample anchors its charts.
      expect(chart.range.tl.nativeCol).toBe(0);
      expect(chart.range.br.nativeCol).toBe(8);
      expect(chart.range.br.nativeRow).toBe(top + 1);
      expect(sheet.getRow(top + 1).height).toBe((CHART_HEIGHT_PX * 3) / 4);
    }
    expect(CHART_HEIGHT_PX).toBeLessThan(300); // "size it down a little"
    expect(rowOf(sheet, 'Site Data')).toBeGreaterThan(
      Math.max(...charts.map((chart) => chart.range.br.nativeRow)),
    );
  });

  it('puts the table in a full grid: headings centred, text left, m² and kg on the right', async () => {
    const sheet = await sheetOf({ dailyChart: null, zoneChart: null });
    const headings = rowOf(sheet, 'Customer');
    const first = sheet.getRow(headings + 1);

    const siteData = sheet.getCell(headings - 1, 1);
    expect(siteData.value).toBe('Site Data');
    expect(siteData.alignment?.horizontal).toBe('center');

    sheet.getRow(headings).eachCell((cell) => {
      expect(cell.alignment?.horizontal).toBe('center');
      expect(cell.font?.bold).toBe(true);
    });
    for (let column = 1; column <= 8; column += 1) {
      const cell = first.getCell(column);
      expect(cell.font?.name).toBe('Arial');
      expect(cell.border).toMatchObject({
        top: { style: 'thin' },
        left: { style: 'thin' },
        bottom: { style: 'thin' },
        right: { style: 'thin' },
      });
    }
    expect(first.getCell(1).alignment?.horizontal).toBe('left');
    // Numbers his customers' systems can add up — his sample had "1059.4000" as text.
    expect(first.getCell(7).value).toBe(1059.4);
    expect(first.getCell(7).alignment?.horizontal).toBe('right');
    expect(first.getCell(8).value).toBe(616);
    expect(first.getCell(8).alignment?.horizontal).toBe('right');
    // The total stays (decided 2 Dec), and no filter buttons: his has none.
    expect(sheet.getRow(headings + 2).getCell(1).value).toBe('Total — 1 pickup');
    expect(sheet.autoFilter).toBeUndefined();
  });
});
