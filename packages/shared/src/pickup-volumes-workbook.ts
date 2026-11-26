import ExcelJS from 'exceljs';
import type { PickupVolumeReport } from './schemas/reports.js';

/**
 * The Pickup Volumes spreadsheet — Matt's TransVirtual export, rebuilt (2 Nov).
 *
 * ── What it reproduces ─────────────────────────────────────────────────────
 * His sheet, top to bottom: the title and the logo, the period, the "Daily
 * Pickup Volume (kgs)" chart, the "Pickup Volume (kgs) by Zone" chart, then
 * "Site Data" — one row per pickup: Customer, Zone, PU Date, Job Ref (the
 * PO), Address, Suburb, m², Weight (kg). Two additions, both because the file
 * gets forwarded: which customers it covers, and a totals row.
 *
 * ── Who builds it ──────────────────────────────────────────────────────────
 * The browser, for "Download Excel": the screen already holds the report, so
 * the file cannot disagree with what the office is looking at, and the charts
 * are pictures (as in Matt's file) the browser draws with its own fonts.
 *
 * The API, for the monthly email to a customer (Matt, 16 Nov) — the same
 * builder, so the two files cannot drift apart. The server has no canvas to
 * draw the charts with, so where a chart picture is missing the same figures
 * go in as a small table instead.
 *
 * ⚠️ Its own entry point (`@plastago/shared/pickup-volumes-workbook`), never
 * re-exported from the package root: ExcelJS is ~1 MB, and the web tab imports
 * this LAZILY, only when "Download Excel" is clicked, into the office-only
 * `spreadsheet` chunk.
 */

const BRAND_GREEN = 'FF1A4D3A';
const MUTED = 'FF6B7280';
const HEADER_FILL = 'FFE8F0EB';

/** Matt's eight columns, sized for what they hold. Widths are Excel character units. */
const COLUMNS = [
  { header: 'Customer', width: 34 },
  { header: 'Zone', width: 13 },
  { header: 'PU Date', width: 12 },
  { header: 'Job Ref', width: 18 },
  { header: 'Address', width: 36 },
  { header: 'Suburb', width: 18 },
  { header: 'm²', width: 11 },
  { header: 'Weight (kg)', width: 12 },
] as const;

/** Excel's own conversion: a column `width` units wide is about this many pixels. */
const pixelsOf = (width: number) => Math.round(width * 7 + 5);
/** The width the two charts span — every column, edge to edge. */
export const CHART_WIDTH_PX = COLUMNS.reduce((sum, column) => sum + pixelsOf(column.width), 0);
export const CHART_HEIGHT_PX = 300;
/** Default rows are 15pt, which Excel draws 20px tall. */
const ROW_PX = 20;

export interface WorkbookPictures {
  /**
   * PNG data URLs, or null where there is no canvas to draw them (the server,
   * or a browser without one) — the figures then go in as a small table.
   */
  dailyChart: string | null;
  zoneChart: string | null;
  /** `extension` defaults to PNG; a brand logo stored on the server may be a JPEG. */
  logo: { dataUrl: string; width: number; height: number; extension?: 'png' | 'jpeg' } | null;
}

/**
 * The workbook, as bytes. Pure: everything it prints is passed in, so it can
 * be read back and checked without a browser.
 */
export async function buildPickupVolumesWorkbook(
  report: PickupVolumeReport,
  customers: readonly string[],
  pictures: WorkbookPictures,
  /** The freight items it was narrowed to (Matt, 16 Nov); empty means every item. */
  items: readonly string[] = [],
): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PlastaGo';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Pickup volumes', {
    pageSetup: {
      paperSize: 9, // A4
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
    },
  });
  sheet.columns = COLUMNS.map((column) => ({ width: column.width }));

  /* ── The heading ───────────────────────────────────────────────────── */
  const { from, to } = report.filters;
  sheet.getRow(1).height = 30;
  sheet.getCell('A1').value = isWholeMonth(from, to) ? 'Monthly Pickup Volumes' : 'Pickup Volumes';
  sheet.getCell('A1').font = { bold: true, size: 16, color: { argb: BRAND_GREEN } };
  sheet.getCell('A1').alignment = { vertical: 'middle' };
  sheet.getCell('A2').value = `${dmy(from)} - ${dmy(to)}`;
  sheet.getCell('A2').font = { size: 11, color: { argb: MUTED } };
  sheet.getCell('A3').value = customersLine(customers);
  sheet.getCell('A3').font = { size: 10, color: { argb: MUTED } };
  // Only when narrowed: a file for every item reads exactly as it did before.
  if (items.length > 0) {
    sheet.getCell('A4').value = itemsLine(items);
    sheet.getCell('A4').font = { size: 10, color: { argb: MUTED } };
  }

  if (pictures.logo) {
    const height = 34;
    const width = Math.round(pictures.logo.width * (height / pictures.logo.height));
    const logo = workbook.addImage({
      base64: pictures.logo.dataUrl,
      extension: pictures.logo.extension ?? 'png',
    });
    // Right-aligned over the last columns, as Matt's sits.
    sheet.addImage(logo, { tl: { col: 5.2, row: 0.1 }, ext: { width, height } });
  }
  sheet.getCell('F2').value = 'Leading the way in plasterboard recycling.';
  sheet.getCell('F2').font = { italic: true, size: 9, color: { argb: MUTED } };

  /* ── The two charts ────────────────────────────────────────────────── */
  let row = 5;
  const chartRows = Math.ceil(CHART_HEIGHT_PX / ROW_PX) + 1;
  const charts = [
    {
      picture: pictures.dailyChart,
      title: 'Daily Pickup Volume (kgs)',
      heading: 'Day',
      points: report.byDay.map((day) => ({ label: excelDate(day.date), kg: day.weightKg })),
    },
    {
      picture: pictures.zoneChart,
      title: 'Pickup Volume (kgs) by Zone',
      heading: 'Zone',
      points: report.byZone.map((zone) => ({ label: zone.label, kg: zone.weightKg })),
    },
  ];
  for (const chart of charts) {
    if (chart.picture) {
      const image = workbook.addImage({ base64: chart.picture, extension: 'png' });
      sheet.addImage(image, {
        tl: { col: 0, row: row - 1 },
        ext: { width: CHART_WIDTH_PX, height: CHART_HEIGHT_PX },
      });
      row += chartRows;
      continue;
    }

    // No picture to show (the emailed file): the chart's figures, as a table.
    sheet.getCell(`A${String(row)}`).value = chart.title;
    sheet.getCell(`A${String(row)}`).font = { bold: true, size: 12, color: { argb: BRAND_GREEN } };
    row += 1;
    const heading = sheet.getRow(row);
    heading.values = [chart.heading, 'kg'];
    heading.font = { bold: true };
    for (const column of [1, 2]) {
      const cell = heading.getCell(column);
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
      cell.border = { bottom: { style: 'thin', color: { argb: BRAND_GREEN } } };
    }
    for (const point of chart.points) {
      row += 1;
      const line = sheet.getRow(row);
      line.values = [point.label, point.kg];
      if (point.label instanceof Date) line.getCell(1).numFmt = 'd/mm/yyyy';
      line.getCell(2).numFmt = '#,##0';
    }
    row += 2;
  }

  /* ── Site Data ─────────────────────────────────────────────────────── */
  sheet.getCell(`A${String(row)}`).value = 'Site Data';
  sheet.getCell(`A${String(row)}`).font = { bold: true, size: 12, color: { argb: BRAND_GREEN } };
  row += 1;

  const headerRow = row;
  const header = sheet.getRow(headerRow);
  header.values = COLUMNS.map((column) => column.header);
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    cell.border = { bottom: { style: 'thin', color: { argb: BRAND_GREEN } } };
  });

  for (const pickup of report.rows) {
    row += 1;
    const line = sheet.getRow(row);
    line.values = [
      pickup.customer,
      pickup.zone,
      // A real date, so the column sorts and filters as one — Matt's were text.
      excelDate(pickup.pickedUpOn),
      pickup.jobRef ?? '',
      pickup.address,
      pickup.suburb,
      pickup.areaM2 ?? null,
      // Blank, never 0, for a job nobody weighed.
      pickup.weightKg ?? null,
    ];
    line.getCell(3).numFmt = 'd/mm/yyyy';
    line.getCell(7).numFmt = '#,##0.00';
    line.getCell(8).numFmt = '#,##0';
  }

  row += 1;
  const total = sheet.getRow(row);
  total.values = [
    `Total — ${report.totalJobs.toLocaleString('en-AU')} ${report.totalJobs === 1 ? 'pickup' : 'pickups'}`,
    '',
    '',
    '',
    '',
    '',
    report.totalAreaM2,
    report.totalWeightKg,
  ];
  total.font = { bold: true };
  total.getCell(7).numFmt = '#,##0.00';
  total.getCell(8).numFmt = '#,##0';
  total.eachCell((cell) => {
    cell.border = { top: { style: 'thin', color: { argb: BRAND_GREEN } } };
  });

  if (report.truncated) {
    row += 2;
    sheet.getCell(`A${String(row)}`).value =
      `Only the first ${report.rows.length.toLocaleString('en-AU')} pickups are listed. ` +
      'The charts and the totals cover all of them — narrow the dates or the customers to list every one.';
    sheet.getCell(`A${String(row)}`).font = { italic: true, color: { argb: MUTED } };
  }

  // Filter buttons on the header, over the listed rows only.
  sheet.autoFilter = {
    from: { row: headerRow, column: 1 },
    to: { row: headerRow + report.rows.length, column: COLUMNS.length },
  };

  return workbook.xlsx.writeBuffer();
}

/** `Pickup volumes 2026-08-01 to 2026-08-31.xlsx`. */
export function workbookFileName(report: PickupVolumeReport): string {
  return `Pickup volumes ${report.filters.from} to ${report.filters.to}.xlsx`;
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

/** `2026-08-01` → `1/08/2026`, as Matt's period line reads. */
function dmy(iso: string): string {
  return `${String(Number(iso.slice(8, 10)))}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/**
 * A plain calendar date for Excel. UTC midnight on purpose: ExcelJS turns a
 * `Date` into a day number from its UTC value, so this is the same day in
 * every timezone the file is opened in.
 */
function excelDate(iso: string): Date {
  return new Date(
    Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))),
  );
}

/** From the 1st to the last day of the same month — Matt's "Monthly" report. */
function isWholeMonth(from: string, to: string): boolean {
  if (from.slice(0, 7) !== to.slice(0, 7) || !from.endsWith('-01')) return false;
  const last = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0)).getUTCDate();
  return Number(to.slice(8, 10)) === last;
}

/** Which freight items the file covers, when it was narrowed to some (16 Nov). */
function itemsLine(items: readonly string[]): string {
  const shown = items.slice(0, 4).join(', ');
  return items.length > 4
    ? `Freight items: ${shown} and ${String(items.length - 4)} more`
    : `Freight items: ${shown}`;
}

/** Who the file covers. A long list is cut short — the rows name every customer anyway. */
function customersLine(customers: readonly string[]): string {
  if (customers.length === 0) return 'All customers';
  const shown = customers.slice(0, 4).join(', ');
  return customers.length > 4
    ? `Customers: ${shown} and ${String(customers.length - 4)} more`
    : `Customers: ${shown}`;
}
