'use client';

import { useId } from 'react';

export interface AreaSeries {
  /** Stable identity (e.g. the product key); labels can repeat, keys cannot. Defaults to the label. */
  key?: string;
  label: string;
  values: number[];
  /** CSS colour; defaults to the series palette tokens (--series-1 ...). */
  color?: string;
}

export interface AreaChartProps {
  series: AreaSeries[];
  /** Accessible name prefix, e.g. "Pretplate po proizvodu". */
  label?: string;
  /** Captions under the first and the last point of the x axis. */
  xLabels?: { start: string; end: string };
  emptyMessage?: string;
}

const W = 600;
const H = 220;
const TOP = 14; // headroom so the highest point does not touch the card edge
const GRID = [0.25, 0.5, 0.75];

// The palette lives in globals.css (:root / html:not(.dark)) so the colours follow the theme.
const paletteColor = (i: number) => `var(--series-${(i % 4) + 1})`;

/**
 * Hand-drawn SVG area chart (no chart library): one smoothed line with a gradient fill per series, on a shared
 * y scale that starts at zero. It is a single `role="img"` whose name states each series' range, because the
 * numbers behind the shape matter more than the shape. With no series, or only zeros, it renders a plain
 * message instead of an empty frame (and nothing is ever divided by a zero maximum).
 */
export function AreaChart({ series, label = 'Grafikon', xLabels, emptyMessage = 'Još nema podataka' }: AreaChartProps) {
  const gradientBase = useId().replace(/:/g, '');
  const points = Math.max(0, ...series.map((s) => s.values.length));
  const max = Math.max(0, ...series.flatMap((s) => s.values));
  if (series.length === 0 || points < 2 || max <= 0) return <p className="chart-empty">{emptyMessage}</p>;

  const x = (i: number) => (i / (points - 1)) * W;
  const y = (v: number) => H - (v / max) * (H - TOP);

  function line(values: number[]): string {
    return values
      .map((v, i) => {
        if (i === 0) return `M${x(0).toFixed(1)},${y(v).toFixed(1)}`;
        // Horizontal tangents at every point: smooth without overshooting below zero or above the maximum.
        const mid = (x(i - 1) + x(i)) / 2;
        return `C${mid.toFixed(1)},${y(values[i - 1]).toFixed(1)} ${mid.toFixed(1)},${y(v).toFixed(1)} ${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      })
      .join(' ');
  }

  const name = `${label}: ${series
    .map((s) => `${s.label} od ${s.values[0]} do ${s.values[s.values.length - 1]}`)
    .join('; ')}`;

  return (
    <div className="area-chart">
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={name}>
        <defs>
          {series.map((s, i) => (
            <linearGradient key={s.key ?? s.label} id={`${gradientBase}-${i}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={s.color ?? paletteColor(i)} stopOpacity=".5" />
              <stop offset="1" stopColor={s.color ?? paletteColor(i)} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>
        <g stroke="var(--edge-soft)" strokeWidth="1">
          {GRID.map((g) => (
            <line key={g} x1="0" y1={H - g * (H - TOP)} x2={W} y2={H - g * (H - TOP)} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
        {series.map((s, i) => {
          const d = line(s.values);
          return (
            <g key={s.key ?? s.label}>
              <path d={`${d} L${x(s.values.length - 1).toFixed(1)},${H} L0,${H}Z`} fill={`url(#${gradientBase}-${i})`} />
              <path
                data-series={s.label}
                d={d}
                fill="none"
                stroke={s.color ?? paletteColor(i)}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          );
        })}
      </svg>
      <div className="chart-axis" aria-hidden="true">
        <span>{xLabels?.start ?? ''}</span>
        <span className="tabular">najviše {max}</span>
        <span>{xLabels?.end ?? ''}</span>
      </div>
      <ul className="legend legend-row" aria-hidden="true">
        {series.map((s, i) => (
          <li key={s.key ?? s.label}>
            <span className="legend-dot" style={{ background: s.color ?? paletteColor(i) }} />
            {s.label} <b className="tabular">{s.values[s.values.length - 1]}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
