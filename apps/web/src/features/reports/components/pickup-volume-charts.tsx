import type { PickupVolumeDay, PickupVolumeZone } from '@plastago/shared';
import {
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';
import { ChartFrame, ChartTooltip } from '@/components/charts/chart-frame';
import { formatDate, formatKilograms } from '@/lib/format';

const AXIS_STYLE = { fill: 'var(--color-muted-foreground)', fontSize: 11 } as const;
const GRID = 'var(--color-border)';
const VALUE_LABEL = { fill: 'var(--color-foreground)', fontSize: 11 } as const;

/** `2026-08-03` → `03/08` — the day, as Matt's chart labels it, without the year. */
function dayLabel(date: string): string {
  return `${date.slice(8, 10)}/${date.slice(5, 7)}`;
}

function datum<TRow>(payload: TooltipContentProps['payload']): TRow | undefined {
  return payload?.[0]?.payload as TRow | undefined;
}

/**
 * "Daily Pickup Volume (kgs)" — one bar per day that had a pickup, each with
 * its kilograms written on it, as on Matt's sheet. Days with no pickup are not
 * drawn: a month of mostly-empty slots hides the ones that matter.
 */
export function DailyPickupChart({
  days,
  className,
}: {
  days: readonly PickupVolumeDay[];
  className?: string;
}) {
  const rows = days.map((day) => ({ ...day, label: dayLabel(day.date) }));

  return (
    <ChartFrame
      className={className}
      title="Daily pickup volume (kg)"
      description="Kilograms collected on each day that had a pickup."
      tableHead={['Date', 'Pickups', 'kg']}
      tableRows={days.map((day) => [formatDate(day.date), day.jobs, day.weightKg])}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 18, right: 8, bottom: 4, left: -12 }}>
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} tick={AXIS_STYLE} />
          <YAxis
            tickLine={false}
            axisLine={false}
            tick={AXIS_STYLE}
            allowDecimals={false}
            width={56}
          />
          <Tooltip
            cursor={{ fill: 'var(--color-muted)', opacity: 0.5 }}
            content={({ active, payload }: TooltipContentProps) => {
              if (!active) return null;
              const row = datum<(typeof rows)[number]>(payload);
              if (!row) return null;
              return (
                <ChartTooltip
                  label={formatDate(row.date)}
                  rows={[
                    { label: 'Collected', value: formatKilograms(row.weightKg) },
                    { label: 'Pickups', value: String(row.jobs) },
                  ]}
                />
              );
            }}
          />
          <Bar
            dataKey="weightKg"
            fill="var(--color-chart-primary)"
            radius={[4, 4, 0, 0]}
            isAnimationActive={false}
          >
            {/* Thirty-one labels do not fit a phone; the tooltip and the table carry them there. */}
            {rows.length <= 31 && (
              <LabelList dataKey="weightKg" position="top" style={VALUE_LABEL} />
            )}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}

/** "Pickup volume (kg) by zone" — one bar per zone, in the office's zone order. */
export function ZonePickupChart({ zones }: { zones: readonly PickupVolumeZone[] }) {
  return (
    <ChartFrame
      title="Pickup volume by zone (kg)"
      description="Kilograms collected in each zone over the period."
      tableHead={['Zone', 'Pickups', 'kg']}
      tableRows={zones.map((zone) => [zone.label, zone.jobs, zone.weightKg])}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={[...zones]} margin={{ top: 18, right: 8, bottom: 4, left: -12 }}>
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} tick={AXIS_STYLE} />
          <YAxis
            tickLine={false}
            axisLine={false}
            tick={AXIS_STYLE}
            allowDecimals={false}
            width={56}
          />
          <Tooltip
            cursor={{ fill: 'var(--color-muted)', opacity: 0.5 }}
            content={({ active, payload }: TooltipContentProps) => {
              if (!active) return null;
              const zone = datum<PickupVolumeZone>(payload);
              if (!zone) return null;
              return (
                <ChartTooltip
                  label={zone.label}
                  rows={[
                    { label: 'Collected', value: formatKilograms(zone.weightKg) },
                    { label: 'Pickups', value: String(zone.jobs) },
                  ]}
                />
              );
            }}
          />
          <Bar
            dataKey="weightKg"
            fill="var(--color-chart-primary)"
            radius={[4, 4, 0, 0]}
            maxBarSize={120}
            isAnimationActive={false}
          >
            <LabelList dataKey="weightKg" position="top" style={VALUE_LABEL} />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}
