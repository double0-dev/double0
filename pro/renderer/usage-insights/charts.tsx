import { useState, type ReactNode } from 'react';
import { cn } from '@renderer/lib/utils';
import { seriesClass } from './series';

/** Usage insights' charts: hand-drawn SVG, no chart dependency. */

const TEXT_10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';

/** A hover tooltip anchored at a point in the chart box. */
function Tip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <div
      role="tooltip"
      style={{ left: `${x}%`, top: y }}
      className={cn(
        'pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border border-border-strong bg-popover px-2 py-1 font-mono text-popover-foreground shadow-md',
        TEXT_10,
      )}
    >
      {children}
    </div>
  );
}

export function Legend({ items }: { items: { label: string; series: string }[] }) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-foreground-muted',
        TEXT_10,
      )}
    >
      {items.map((it) => (
        <span key={it.label} className="flex items-center gap-1.5">
          <span className={cn('size-2 rounded-[2px]', it.series)} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

export type StackDatum = { label: string; parts: number[]; tip: ReactNode };

/**
 * Bars stacked per day; 2px surface gaps between segments, the top segment's
 * end rounded. One y-axis (the total), recessive grid.
 */
export function StackedBars({
  data,
  height = 140,
  format,
}: {
  data: StackDatum[];
  height?: number;
  format: (n: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.parts.reduce((a, b) => a + b, 0)));
  const n = Math.max(1, data.length);
  const slot = 100 / n;
  const bar = Math.max(slot * 0.68, 0.4);
  const labelEvery = Math.ceil(n / 8);
  return (
    <div className="relative" onMouseLeave={() => setHover(null)}>
      <div className={cn('mb-1 font-mono text-foreground-subtle', TEXT_10)}>{format(max)}</div>
      <svg
        viewBox={`0 0 100 ${height}`}
        preserveAspectRatio="none"
        className="block w-full"
        style={{ height }}
        role="img"
        aria-label="Daily chart"
      >
        <line
          x1="0"
          x2="100"
          y1={height - 0.5}
          y2={height - 0.5}
          className="stroke-border"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1="0"
          x2="100"
          y1={0.5}
          y2={0.5}
          className="stroke-border"
          strokeDasharray="2 3"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
        />
        {data.map((d, i) => {
          let y = height;
          const x = i * slot + (slot - bar) / 2;
          return (
            <g key={d.label} onMouseEnter={() => setHover(i)}>
              <rect x={i * slot} y={0} width={slot} height={height} fill="transparent" />
              {d.parts.map((v, j) => {
                if (v <= 0) return null;
                const h = Math.max(1, (v / max) * (height - 2));
                y -= h;
                return (
                  <rect
                    key={j}
                    x={x}
                    y={y}
                    width={bar}
                    height={Math.max(0.5, h - 1.5)}
                    className={cn(seriesClass(j), hover != null && hover !== i && 'opacity-50')}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>
      <div className={cn('relative mt-1 h-3 font-mono text-foreground-subtle', TEXT_10)}>
        {data.map((d, i) =>
          i % labelEvery === 0 ? (
            <span
              key={d.label}
              style={{ left: `${(i + 0.5) * slot}%` }}
              className="absolute -translate-x-1/2"
            >
              {d.label}
            </span>
          ) : null,
        )}
      </div>
      {hover != null && data[hover] && (
        <Tip x={(hover + 0.5) * slot} y={14}>
          {data[hover].tip}
        </Tip>
      )}
    </div>
  );
}

/** A tiny trend line (one series, no axes) for a table row. */
export function Sparkline({
  values,
  className,
  width = 60,
  height = 16,
  fit = false,
}: {
  values: number[];
  className?: string;
  width?: number;
  height?: number;
  /** Scale from the lowest value, not zero (a rate that moves between 90 and 97). */
  fit?: boolean;
}) {
  const w = width;
  const h = height;
  const max = Math.max(...values, 0);
  const min = fit ? Math.min(...values) : 0;
  if (values.length < 2 || max <= 0)
    return <svg width={w} height={h} className={className} aria-hidden />;
  const span = Math.max(max - min, 1e-9);
  const pts = values.map(
    (v, i) => `${(i / (values.length - 1)) * w},${h - 1 - ((v - min) / span) * (h - 2)}`,
  );
  return (
    <svg width={w} height={h} className={className} aria-hidden>
      <polyline
        points={pts.join(' ')}
        fill="none"
        className="stroke-primary"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** One horizontal bar per row, the share of the largest. */
export function HBar({ value, max, series = 0 }: { value: number; max: number; series?: number }) {
  const pct = max > 0 ? Math.max(1, (value / max) * 100) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn('h-full rounded-full', seriesClass(series))}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/** Sequential: one hue (the accent), lighter → stronger with the value. */
const STEPS = [
  'bg-muted',
  'bg-primary/25',
  'bg-primary/45',
  'bg-primary/70',
  'bg-primary',
] as const;
const stepOf = (v: number, max: number): string =>
  v <= 0 || max <= 0 ? STEPS[0] : STEPS[Math.min(4, 1 + Math.floor((v / max) * 3.999))];

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Activity by weekday (rows, Monday first) and hour (columns). */
export function Heatmap({ grid, unit }: { grid: number[][]; unit: string }) {
  const [hover, setHover] = useState<[number, number] | null>(null);
  const max = Math.max(0, ...grid.flat());
  return (
    <div className="relative" onMouseLeave={() => setHover(null)}>
      <div
        className="grid gap-[2px]"
        style={{ gridTemplateColumns: 'auto repeat(24, minmax(0, 1fr))' }}
      >
        {grid.map((row, d) => [
          <span key={`l${d}`} className={cn('pr-1.5 font-mono text-foreground-subtle', TEXT_10)}>
            {WEEKDAYS[d]}
          </span>,
          ...row.map((v, h) => (
            <span
              key={`${d}-${h}`}
              onMouseEnter={() => setHover([d, h])}
              className={cn('h-[calc(12px*var(--ui-font-scale,1))] rounded-[2px]', stepOf(v, max))}
            />
          )),
        ])}
      </div>
      <div
        className={cn('mt-1 flex justify-between pl-8 font-mono text-foreground-subtle', TEXT_10)}
      >
        <span>0:00</span>
        <span>6:00</span>
        <span>12:00</span>
        <span>18:00</span>
        <span>23:00</span>
      </div>
      {hover && (
        <Tip x={((hover[1] + 1.5) / 25) * 100} y={hover[0] * 14}>
          {WEEKDAYS[hover[0]]} {hover[1]}:00 - {grid[hover[0]][hover[1]].toLocaleString('en-US')}{' '}
          {unit}
        </Tip>
      )}
    </div>
  );
}

/** One calendar row's height, scaled with the app font. */
const CAL_CELL = 'calc(10px * var(--ui-font-scale, 1))';

/** A year of days, one column per week (Monday on top), tokens per day. */
export function YearCalendar({
  days,
  format,
}: {
  days: { day: string; tokens: number }[];
  format: (n: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(0, ...days.map((d) => d.tokens));
  const first = days[0] ? (new Date(`${days[0].day}T12:00:00`).getDay() + 6) % 7 : 0;
  const cells: ({ day: string; tokens: number } | null)[] = [
    ...Array.from({ length: first }, () => null),
    ...days,
  ];
  const weeks = Math.ceil(cells.length / 7);
  return (
    // No scroll box: it clipped the hover tip, and the weeks shrink to fit
    // the width instead (a cell's height stays fixed, never square-to-width).
    <div className="relative" onMouseLeave={() => setHover(null)}>
      <div
        className="grid grid-flow-col gap-[2px]"
        style={{
          gridTemplateRows: `repeat(7, ${CAL_CELL})`,
          gridTemplateColumns: `repeat(${weeks}, minmax(0, 1fr))`,
        }}
      >
        {cells.map((c, i) =>
          c ? (
            <span
              key={c.day}
              onMouseEnter={() => setHover(i)}
              className={cn('rounded-[2px]', stepOf(c.tokens, max))}
            />
          ) : (
            <span key={`pad${i}`} />
          ),
        )}
      </div>
      {hover != null && cells[hover] && (
        <Tip x={((Math.floor(hover / 7) + 0.5) / weeks) * 100} y={(hover % 7) * 12}>
          {cells[hover]!.day} - {format(cells[hover]!.tokens)} tokens
        </Tip>
      )}
    </div>
  );
}

/** A headline number with a label and an optional change against the last period. */
export function StatTile({
  label,
  value,
  delta,
  hint,
}: {
  label: string;
  value: string;
  delta?: string | null;
  hint?: string;
}) {
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border bg-surface px-3 py-2.5"
      title={hint}
    >
      <span
        className={cn(
          'truncate font-mono font-semibold tracking-[0.5px] text-foreground-subtle',
          TEXT_10,
        )}
      >
        {label}
      </span>
      <span className="truncate font-mono text-[length:calc(18px*var(--ui-font-scale,1))] font-semibold text-foreground">
        {value}
      </span>
      {/* The line is always there, empty or not, so tiles keep one height. */}
      <span aria-hidden={delta == null} className={cn('font-mono text-foreground-muted', TEXT_10)}>
        {delta != null ? `${delta} vs previous` : '\u00a0'}
      </span>
    </div>
  );
}
