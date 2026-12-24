'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { GlassCard } from '@/components/glass/GlassCard';
import { Sparkline } from '@/components/dashboard/Sparkline';
import { motionAllowed as canAnimate } from '@/lib/prefs';

export interface KpiTrend {
  text: string;
  direction?: 'up' | 'down' | 'flat';
  /** `warning` draws the line in the warning colour and exposes it as `data-tone` for tests and styles. */
  tone?: 'warning' | 'normal';
  testId?: string;
}

export interface KpiCardProps {
  label: string;
  value: number;
  trend?: KpiTrend;
  /** True while the trend is still on its way: keeps an empty row where it will appear, so the card does not grow. */
  trendPending?: boolean;
  spark?: number[];
  /** CSS colour (a token) for the sparkline. */
  sparkColor?: string;
  /** `warning` highlights the whole card. */
  tone?: 'warning' | 'normal';
  badge?: ReactNode;
  /** A link or button shown under the figure (e.g. a way into the queue). */
  action?: ReactNode;
  testId?: string;
  className?: string;
  /** Extra content under the figures (the large card's breakdown and buttons). */
  children?: ReactNode;
}

// Literal class names on purpose: Tailwind drops @layer component classes it cannot find as whole strings.
const TREND_CLASS = {
  up: 'kpi-trend kpi-trend-up',
  down: 'kpi-trend kpi-trend-down',
  flat: 'kpi-trend',
} as const;

const COUNT_UP_MS = 800;

/**
 * Counts from 0 to `target` with an ease-out. No animation (the value is simply the target) when the viewer asks
 * for reduced motion or the browser cannot tell — the final number is always what ends up on screen, and it is
 * the only thing a screen reader or a test ever sees as the stable value.
 */
function useCountUp(target: number): number {
  const [shown, setShown] = useState<number>(() => (canAnimate() ? 0 : target));
  // Where the last animation stopped, so a refetch counts on from there instead of replaying from zero.
  const shownRef = useRef(shown);
  shownRef.current = shown;

  useEffect(() => {
    if (!canAnimate()) {
      setShown(target);
      return;
    }
    let frame = 0;
    const from = shownRef.current;
    // Start from the first frame's own timestamp: rAF timestamps and performance.now() can differ in origin.
    let start: number | null = null;
    const tick = (now: number) => {
      if (start === null) start = now;
      const t = Math.min(1, (now - start) / COUNT_UP_MS);
      const eased = 1 - Math.pow(1 - t, 3);
      setShown(Math.round(from + (target - from) * eased));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target]);

  return shown;
}

/** One headline figure: label, counted-up value, trend line, warning badge and a sparkline in the corner. */
export function KpiCard({ label, value, trend, trendPending, spark, sparkColor, tone = 'normal', badge, action, testId, className, children }: KpiCardProps) {
  const shown = useCountUp(value);
  return (
    <GlassCard interactive className={className ? `kpi ${className}` : 'kpi'} data-testid={testId} data-tone={tone}>
      <div className="kpi-label">
        {label}
        {badge}
      </div>
      <div className="kpi-value" data-testid="kpi-value">
        {shown}
      </div>
      {trend && (
        <div className={TREND_CLASS[trend.direction ?? 'flat']} data-tone={trend.tone ?? 'normal'} data-testid={trend.testId}>
          {trend.text}
        </div>
      )}
      {!trend && trendPending && <div className="kpi-trend kpi-trend-pending" data-testid="kpi-trend-pending" aria-hidden="true" />}
      {action && <div className="kpi-action">{action}</div>}
      {spark && <Sparkline values={spark} color={sparkColor} />}
      {children}
    </GlassCard>
  );
}
