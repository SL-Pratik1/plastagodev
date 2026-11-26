import type { PickupVolumeReport } from '@plastago/shared';
// Shared with the API's monthly email (16 Nov), so the two files are one file.
import {
  CHART_HEIGHT_PX,
  CHART_WIDTH_PX,
  buildPickupVolumesWorkbook,
  workbookFileName,
  type WorkbookPictures,
} from '@plastago/shared/pickup-volumes-workbook';

/**
 * "Download Excel" on the Pickup Volumes tab (2 Nov): draw the two charts and
 * fetch the logo, build the workbook, and hand the browser the file.
 *
 * ⚠️ LAZY, like the workbook module it imports — see the note there.
 */
export async function downloadPickupVolumes(
  report: PickupVolumeReport,
  customers: readonly string[],
  /** The freight items it was narrowed to (16 Nov); empty means every item. */
  items: readonly string[] = [],
): Promise<void> {
  const pictures: WorkbookPictures = {
    dailyChart: drawBarChart({
      title: 'Daily Pickup Volume (kgs)',
      legend: 'Daily picked up kgs',
      bars: report.byDay.map((day) => ({ label: dmyShort(day.date), value: day.weightKg })),
      slantLabels: true,
    }),
    zoneChart: drawBarChart({
      title: 'Pickup Volume (kgs) by Zone',
      legend: 'Picked up kgs',
      bars: report.byZone.map((zone) => ({ label: zone.label, value: zone.weightKg })),
      slantLabels: false,
    }),
    logo: await loadLogo(),
  };

  const bytes = await buildPickupVolumesWorkbook(report, customers, pictures, items);
  save(
    new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    workbookFileName(report),
  );
}

/* ── The charts, as pictures ─────────────────────────────────────────────── */

const FONT = 'Arial, Helvetica, sans-serif';
const BAR = '#2f7d55';
const INK = '#374151';
const MUTED = '#6b7280';
const GRID = '#e5e7eb';

/**
 * A bar chart drawn on a canvas, as a PNG data URL — Matt's charts are
 * pictures too. Drawn at twice the size it is shown, so it stays sharp when
 * the sheet is zoomed or printed. Null where the browser offers no canvas.
 */
function drawBarChart(input: {
  title: string;
  legend: string;
  bars: ReadonlyArray<{ label: string; value: number }>;
  slantLabels: boolean;
}): string | null {
  const width = CHART_WIDTH_PX;
  const height = CHART_HEIGHT_PX;
  const scale = 2;

  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.scale(scale, scale);

  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, width, height);

  g.fillStyle = INK;
  g.font = `bold 16px ${FONT}`;
  g.textAlign = 'center';
  g.textBaseline = 'top';
  g.fillText(input.title, width / 2, 12);

  const left = 64;
  const right = width - 16;
  const top = 64;
  const bottom = height - (input.slantLabels ? 62 : 34);

  // The legend, top-left, as Matt's has it.
  g.fillStyle = BAR;
  g.fillRect(left + 8, 42, 12, 12);
  g.fillStyle = MUTED;
  g.font = `12px ${FONT}`;
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.fillText(input.legend, left + 26, 48);

  /* Axis: five steps to a round number at or above the tallest bar. */
  const peak = Math.max(0, ...input.bars.map((bar) => bar.value));
  const step = niceStep(peak / 5);
  const max = step * 5;
  g.textAlign = 'right';
  g.font = `11px ${FONT}`;
  for (let tick = 0; tick <= 5; tick += 1) {
    const y = bottom - ((bottom - top) * tick) / 5;
    g.strokeStyle = GRID;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(left, Math.round(y) + 0.5);
    g.lineTo(right, Math.round(y) + 0.5);
    g.stroke();
    g.fillStyle = MUTED;
    g.fillText((step * tick).toLocaleString('en-AU'), left - 8, y);
  }

  const count = input.bars.length;
  if (count === 0) {
    g.fillStyle = MUTED;
    g.textAlign = 'center';
    g.font = `13px ${FONT}`;
    g.fillText('No pickups in this period', (left + right) / 2, (top + bottom) / 2);
    return canvas.toDataURL('image/png');
  }

  const slot = (right - left) / count;
  const barWidth = Math.min(slot * 0.72, 140);
  // Value labels only where they fit; a year of days would be a smear of digits.
  const showValues = slot >= 28;
  // Every n-th date when there are too many to print side by side.
  const labelEvery = Math.max(
    1,
    Math.ceil(count / Math.floor((right - left) / (input.slantLabels ? 22 : 70))),
  );

  input.bars.forEach((bar, index) => {
    const x = left + slot * index + (slot - barWidth) / 2;
    const barHeight = max === 0 ? 0 : ((bottom - top) * bar.value) / max;
    g.fillStyle = BAR;
    g.fillRect(x, bottom - barHeight, barWidth, barHeight);

    if (showValues) {
      g.fillStyle = INK;
      g.font = `bold 11px ${FONT}`;
      g.textAlign = 'center';
      g.textBaseline = 'bottom';
      g.fillText(bar.value.toLocaleString('en-AU'), x + barWidth / 2, bottom - barHeight - 3);
    }

    if (index % labelEvery === 0) {
      g.fillStyle = MUTED;
      g.font = `11px ${FONT}`;
      if (input.slantLabels) {
        g.save();
        g.translate(x + barWidth / 2, bottom + 8);
        g.rotate(-Math.PI / 4);
        g.textAlign = 'right';
        g.textBaseline = 'middle';
        g.fillText(bar.label, 0, 0);
        g.restore();
      } else {
        g.textAlign = 'center';
        g.textBaseline = 'top';
        g.fillText(bar.label, x + barWidth / 2, bottom + 8);
      }
    }
  });

  g.strokeStyle = MUTED;
  g.beginPath();
  g.moveTo(left, bottom + 0.5);
  g.lineTo(right, bottom + 0.5);
  g.stroke();

  return canvas.toDataURL('image/png');
}

/** 1, 2 or 5 × a power of ten — never less than 1, so an all-zero chart still has an axis. */
function niceStep(raw: number): number {
  if (raw <= 1) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * power;
}

/** `2026-08-03` → `03/08/2026` — the daily chart's labels, as on Matt's. */
function dmyShort(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/* ── The logo, and the file ──────────────────────────────────────────────── */

/**
 * The PlastaGo wordmark the app already serves, as a data URL and its size.
 * Null if it cannot be read — the file is still worth having without it.
 */
async function loadLogo(): Promise<WorkbookPictures['logo']> {
  try {
    const response = await fetch('/brand/plastago-wordmark.png');
    if (!response.ok) return null;
    const blob = await response.blob();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') resolve(reader.result);
        else reject(new Error('The logo could not be read'));
      };
      reader.onerror = () => {
        reject(new Error('The logo could not be read'));
      };
      reader.readAsDataURL(blob);
    });
    const { width, height } = await createImageBitmap(blob);
    return { dataUrl, width, height };
  } catch {
    return null;
  }
}

/** Hand the browser a file to save. The link is revoked once the click has started the download. */
function save(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 30_000);
}
