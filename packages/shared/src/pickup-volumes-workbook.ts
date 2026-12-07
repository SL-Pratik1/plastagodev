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
 * ── Laid out as his sample (Matthew, 1 Dec) ────────────────────────────────
 * *"Things should be more lined up; elements are a bit everywhere… I actually
 * prefer the other layout; it's nicer on the eyes… The appearance within the
 * cells should be merged and centered… For the graph, size it down a little
 * and ensure branding shows up… The really important stuff is the data
 * table."* So, as his TransVirtual sample (785743_01092026080430.xlsx): A4
 * PORTRAIT, fitted to one page wide; Arial throughout; the title merged and
 * centred over the left of the sheet with the logo centred in its own merged
 * box on the right and the tagline under it; a rule under the heading; both
 * charts full width and shorter; "Site Data" centred in a box; and the table
 * in a full grid with centred headings. Kept from ours, because he likes it:
 * the green ("I like the green"). Decided where he said nothing: m² and kg are
 * real numbers, right-aligned so their digits line up (his sample stored them
 * as left-aligned text — "1059.4000" — which a customer's system cannot add
 * up), and the totals row stays. No filter buttons: his has none, and on ours
 * they covered the end of "Weight (kg)".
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
const GRID = 'FFA6A6A6';
const FONT = 'Arial';

/**
 * Matt's eight columns, printed on an A4 page upright as his are (fitted to
 * the width). Customer and Address are wide enough for "Clarendon Homes (NSW)
 * Pty Ltd" and "Lot 534 (#215) North Macquarie Road" — his cut both off.
 * Widths are Excel character units (of the workbook's default font).
 */
const COLUMNS = [
  { header: 'Customer', width: 26 },
  { header: 'Zone', width: 10 },
  { header: 'PU Date', width: 9.5 },
  { header: 'Job Ref', width: 12 },
  { header: 'Address', width: 30 },
  { header: 'Suburb', width: 13 },
  { header: 'm²', width: 9.5 },
  { header: 'Weight (kg)', width: 10.5 },
] as const;
const LAST_COLUMN = 'H';
/** The heading splits as his: the title over Customer…Address, the logo over Suburb…Weight. */
const TITLE_COLUMNS = { from: 'A', to: 'E' } as const;
const LOGO_FIRST_COLUMN = 5; // F, 0-based
const LOGO_LAST_COLUMN = 7; // H, 0-based

/** Excel's own conversion: a column `width` units wide is about this many pixels. */
const pixelsOf = (width: number) => Math.round(width * 7 + 5);
/** The width the two charts span — every column, edge to edge. */
export const CHART_WIDTH_PX = COLUMNS.reduce((sum, column) => sum + pixelsOf(column.width), 0);
/** Shorter than the 300 it was — "size it down a little" (Matthew, 1 Dec). */
export const CHART_HEIGHT_PX = 240;

/** Row heights in points (Excel draws 1pt as 4/3 px). */
const TITLE_ROW_PT = 40;
const RULE_ROW_PT = 6;
/** Pixels → points, and pixels → the EMUs a picture's anchor is measured in. */
const ptOf = (px: number) => (px * 3) / 4;
const EMU_PER_PX = 9525;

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
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      horizontalCentered: true,
      // His narrow margins: 0.2 inch all round.
      margins: { left: 0.2, right: 0.2, top: 0.2, bottom: 0.2, header: 0, footer: 0 },
    },
  });
  sheet.columns = COLUMNS.map((column) => ({ width: column.width }));

  /* ── The heading ───────────────────────────────────────────────────── */
  const { from, to } = report.filters;
  sheet.getRow(1).height = TITLE_ROW_PT;
  banner(sheet, `${TITLE_COLUMNS.from}1:${TITLE_COLUMNS.to}1`, {
    value: isWholeMonth(from, to) ? 'Monthly Pickup Volumes' : 'Pickup Volumes',
    font: { bold: true, size: 20, color: { argb: BRAND_GREEN } },
  });
  // The logo's own box, so the picture sits in a cell like his, not over the grid.
  sheet.mergeCells(`F1:${LAST_COLUMN}1`);
  banner(sheet, `${TITLE_COLUMNS.from}2:${TITLE_COLUMNS.to}2`, {
    value: `${dmy(from)} - ${dmy(to)}`,
    font: { bold: true, size: 9, color: { argb: BRAND_GREEN } },
  });
  banner(sheet, `F2:${LAST_COLUMN}2`, {
    value: 'Leading the way in plasterboard recycling.',
    font: { bold: true, size: 8, color: { argb: BRAND_GREEN } },
  });
  if (pictures.logo) placeLogo(workbook, sheet, pictures.logo);

  let row = 3;
  banner(sheet, `A${String(row)}:${LAST_COLUMN}${String(row)}`, {
    value: customersLine(customers),
    font: { size: 9, color: { argb: MUTED } },
  });
  // Only when narrowed: a file for every item reads exactly as it did before.
  if (items.length > 0) {
    row += 1;
    banner(sheet, `A${String(row)}:${LAST_COLUMN}${String(row)}`, {
      value: itemsLine(items),
      font: { size: 9, color: { argb: MUTED } },
    });
  }

  // The rule under the heading, edge to edge, as his.
  row += 1;
  sheet.getRow(row).height = RULE_ROW_PT;
  for (let column = 1; column <= COLUMNS.length; column += 1) {
    sheet.getCell(row, column).border = { bottom: { style: 'thin', color: { argb: BRAND_GREEN } } };
  }
  row += 2;

  /* ── The two charts ────────────────────────────────────────────────── */
  const kgCharts = [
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
  /*
   * Both charts are kg, so both are left out when no kg is shown at all
   * (7 Dec) — a customer shown square metres only, whose file would otherwise
   * list a "0" against every day and zone.
   */
  const charts = report.totalWeightKg === null ? [] : kgCharts;
  for (const chart of charts) {
    if (chart.picture) {
      /*
       * One row the chart's height, and the picture pinned to that row's
       * corners — as his sample pins its charts — so it fills exactly that
       * block and the next thing starts right under it. A picture given a
       * size instead overlapped the next chart wherever Excel drew the rows
       * shorter than written (it did, by a fifth, on a 125% Windows screen).
       */
      sheet.getRow(row).height = ptOf(CHART_HEIGHT_PX);
      const image = workbook.addImage({ base64: chart.picture, extension: 'png' });
      sheet.addImage(image, `A${String(row)}:${LAST_COLUMN}${String(row)}`);
      row += 2;
      continue;
    }

    // No picture to show (the emailed file): the chart's figures, as a small table.
    banner(sheet, `A${String(row)}:${LAST_COLUMN}${String(row)}`, {
      value: chart.title,
      font: { bold: true, size: 10, color: { argb: BRAND_GREEN } },
    });
    row += 1;
    const heading = sheet.getRow(row);
    heading.values = [chart.heading, 'kg'];
    for (const column of [1, 2]) headingCell(heading.getCell(column));
    for (const point of chart.points) {
      row += 1;
      const line = sheet.getRow(row);
      line.values = [point.label, point.kg];
      const label = line.getCell(1);
      bodyCell(label, 'center');
      if (point.label instanceof Date) label.numFmt = 'd/mm/yyyy';
      bodyCell(line.getCell(2), 'right');
      line.getCell(2).numFmt = '#,##0';
    }
    row += 2;
  }

  /* ── Site Data ─────────────────────────────────────────────────────── */
  banner(sheet, `A${String(row)}:${LAST_COLUMN}${String(row)}`, {
    value: 'Site Data',
    font: { bold: true, size: 10, color: { argb: BRAND_GREEN } },
    border: true,
  });
  row += 1;

  const headerRow = row;
  const header = sheet.getRow(headerRow);
  header.values = COLUMNS.map((column) => column.header);
  header.eachCell((cell) => {
    headingCell(cell);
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
    for (let column = 1; column <= COLUMNS.length; column += 1) {
      bodyCell(line.getCell(column), column === 3 ? 'center' : column >= 7 ? 'right' : 'left');
    }
    line.getCell(3).numFmt = 'd/mm/yyyy';
    line.getCell(7).numFmt = '#,##0.00';
    line.getCell(8).numFmt = '#,##0';
  }

  row += 1;
  const total = sheet.getRow(row);
  total.getCell(1).value =
    `Total — ${report.totalJobs.toLocaleString('en-AU')} ${report.totalJobs === 1 ? 'pickup' : 'pickups'}`;
  total.getCell(7).value = report.totalAreaM2;
  total.getCell(8).value = report.totalWeightKg;
  for (let column = 1; column <= COLUMNS.length; column += 1) {
    const cell = total.getCell(column);
    bodyCell(cell, column >= 7 ? 'right' : 'left');
    cell.font = { name: FONT, size: 9, bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
  }
  sheet.mergeCells(`A${String(row)}:F${String(row)}`);
  total.getCell(7).numFmt = '#,##0.00';
  total.getCell(8).numFmt = '#,##0';

  if (report.truncated) {
    row += 2;
    banner(sheet, `A${String(row)}:${LAST_COLUMN}${String(row)}`, {
      value:
        `Only the first ${report.rows.length.toLocaleString('en-AU')} pickups are listed. ` +
        'The charts and the totals cover all of them — narrow the dates or the customers to list every one.',
      font: { italic: true, size: 9, color: { argb: MUTED } },
    });
    sheet.getRow(row).height = 26;
    sheet.getCell(`A${String(row)}`).alignment = {
      horizontal: 'center',
      vertical: 'middle',
      wrapText: true,
    };
  }

  // A long list prints its column headings again at the top of every page.
  sheet.pageSetup.printTitlesRow = `${String(headerRow)}:${String(headerRow)}`;

  return workbook.xlsx.writeBuffer();
}

/** `Pickup volumes 2026-08-01 to 2026-08-31.xlsx`. */
export function workbookFileName(report: PickupVolumeReport): string {
  return `Pickup volumes ${report.filters.from} to ${report.filters.to}.xlsx`;
}

/* ── Layout helpers ──────────────────────────────────────────────────────── */

/** A merged, centred line of text — his headings, title and "Site Data" box. */
function banner(
  sheet: ExcelJS.Worksheet,
  range: string,
  text: { value: string; font: Partial<ExcelJS.Font>; border?: boolean },
): void {
  sheet.mergeCells(range);
  const [first = range, last = range] = range.split(':');
  const cell = sheet.getCell(first);
  cell.value = text.value;
  cell.font = { name: FONT, ...text.font };
  cell.alignment = { horizontal: 'center', vertical: 'middle' };
  if (text.border) {
    // Excel draws a merged box's edges from every cell along them, not the first alone.
    const from = sheet.getCell(first);
    const to = sheet.getCell(last);
    for (let column = Number(from.col); column <= Number(to.col); column += 1) {
      sheet.getCell(Number(from.row), column).border = boxed();
    }
  }
}

/** A column heading: bold, centred, boxed, on the light green. */
function headingCell(cell: ExcelJS.Cell): void {
  cell.font = { name: FONT, size: 9, bold: true };
  cell.alignment = { horizontal: 'center', vertical: 'middle' };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
  cell.border = boxed();
}

/** A cell of the table: Arial, boxed, and aligned for what it holds. */
function bodyCell(cell: ExcelJS.Cell, horizontal: 'left' | 'center' | 'right'): void {
  cell.font = { name: FONT, size: 9 };
  cell.alignment = { horizontal, vertical: 'middle' };
  cell.border = boxed();
}

function boxed(): Partial<ExcelJS.Borders> {
  const side = { style: 'thin' as const, color: { argb: GRID } };
  return { top: side, left: side, bottom: side, right: side };
}

/**
 * The logo, centred in its box (F1:H1) and as large as the box allows —
 * "ensure branding shows up" (Matthew, 1 Dec). It used to be a fixed 34px
 * strip floating at a guessed offset. Placed by exact offsets, because ExcelJS
 * turns a fractional column into an offset with its own rough idea of a
 * column's width.
 */
function placeLogo(
  workbook: ExcelJS.Workbook,
  sheet: ExcelJS.Worksheet,
  logo: NonNullable<WorkbookPictures['logo']>,
): void {
  const columnsPx = COLUMNS.map((column) => pixelsOf(column.width));
  const boxLeft = columnsPx.slice(0, LOGO_FIRST_COLUMN).reduce((sum, px) => sum + px, 0);
  const boxWidth = columnsPx
    .slice(LOGO_FIRST_COLUMN, LOGO_LAST_COLUMN + 1)
    .reduce((sum, px) => sum + px, 0);
  const boxHeight = (TITLE_ROW_PT * 4) / 3;

  // Room to spare top and bottom: Excel can draw the row shorter than written
  // (by a fifth on a 125% screen), and the logo must still sit inside it.
  const scale = Math.min((boxHeight * 0.66) / logo.height, (boxWidth - 12) / logo.width);
  const width = Math.round(logo.width * scale);
  const height = Math.round(logo.height * scale);

  // Which column the left edge falls in, and how far into it.
  let left = boxLeft + (boxWidth - width) / 2;
  let column = 0;
  while (column < columnsPx.length - 1 && left >= (columnsPx[column] ?? 0)) {
    left -= columnsPx[column] ?? 0;
    column += 1;
  }

  const image = workbook.addImage({
    base64: logo.dataUrl,
    extension: logo.extension ?? 'png',
  });
  sheet.addImage(image, {
    // ExcelJS reads these exact offsets (its Anchor takes `nativeCol…`); its
    // types only describe the `{ col, row }` form.
    tl: {
      nativeCol: column,
      nativeColOff: Math.round(left * EMU_PER_PX),
      nativeRow: 0,
      // Near the middle of the row, and still inside it when Excel draws it shorter.
      nativeRowOff: Math.round(((boxHeight * 0.9 - height) / 2) * EMU_PER_PX),
    } as unknown as { col: number; row: number },
    ext: { width, height },
  });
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
