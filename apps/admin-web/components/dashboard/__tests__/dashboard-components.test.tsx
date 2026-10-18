import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AreaChart } from '@/components/dashboard/AreaChart';
import { KpiCard } from '@/components/dashboard/KpiCard';
import { Sparkline } from '@/components/dashboard/Sparkline';
import { StatusRing } from '@/components/dashboard/StatusRing';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubMotion(reduced: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && q.includes('prefers-reduced-motion'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe('KpiCard', () => {
  it('prints the value at once under reduced motion', () => {
    stubMotion(true);
    render(<KpiCard label="Aktivni klijenti" value={48} />);
    expect(screen.getByText('48')).toBeTruthy();
  });

  it('counts up from zero to the value when motion is allowed, and ends on the exact value', async () => {
    stubMotion(false);
    render(<KpiCard label="Aktivni klijenti" value={48} />);
    // First frame shows the start, not the end, so the animation is real and not a no-op.
    expect(screen.getByTestId('kpi-value').textContent).toBe('0');
    await waitFor(() => expect(screen.getByTestId('kpi-value').textContent).toBe('48'), { timeout: 3000 });
  });

  it('exposes the warning tone as data-tone and a normal one otherwise', () => {
    stubMotion(true);
    const { rerender } = render(<KpiCard label="x" value={1} tone="warning" testId="k" />);
    expect(screen.getByTestId('k').getAttribute('data-tone')).toBe('warning');
    rerender(<KpiCard label="x" value={1} testId="k" />);
    expect(screen.getByTestId('k').getAttribute('data-tone')).toBe('normal');
  });
});

describe('Sparkline', () => {
  it('renders nothing for a series with no information (all zero or fewer than two points)', () => {
    const { container, rerender } = render(<Sparkline values={[0, 0, 0, 0]} />);
    expect(container.querySelector('svg')).toBeNull();
    rerender(<Sparkline values={[3]} />);
    expect(container.querySelector('svg')).toBeNull();
  });

  it('draws a flat non-zero series as a level line, never NaN', () => {
    const { container } = render(<Sparkline values={[5, 5, 5, 5]} />);
    const points = container.querySelector('polyline')!.getAttribute('points')!;
    expect(points).not.toMatch(/NaN/);
    expect(new Set(points.split(' ').map((p) => p.split(',')[1])).size).toBe(1);
  });
});

describe('AreaChart', () => {
  it('shows the empty state when every value is zero', () => {
    render(<AreaChart series={[{ label: 'Hotel', values: [0, 0, 0] }]} />);
    expect(screen.getByText('Još nema podataka')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('shows the empty state for no series at all', () => {
    render(<AreaChart series={[]} />);
    expect(screen.getByText('Još nema podataka')).toBeTruthy();
  });

  it('summarises every series in the accessible name', () => {
    render(
      <AreaChart
        label="Pretplate"
        series={[
          { label: 'Hotel', values: [1, 2, 5] },
          { label: 'POS', values: [0, 1, 1] },
        ]}
      />
    );
    const name = screen.getByRole('img').getAttribute('aria-label')!;
    expect(name).toContain('Hotel');
    expect(name).toContain('od 1 do 5');
    expect(name).toContain('POS');
    expect(name).not.toMatch(/NaN/);
  });
});

describe('StatusRing', () => {
  it('shows the empty state when the parts sum to zero', () => {
    render(<StatusRing parts={[{ label: 'Aktivne', value: 0, tone: 'ok' }]} />);
    expect(screen.getByText('Još nema podataka')).toBeTruthy();
  });

  it('lists each part in the legend and names the total', () => {
    render(
      <StatusRing
        parts={[
          { label: 'Aktivne', value: 3, tone: 'ok' },
          { label: 'Probne', value: 1, tone: 'accent' },
        ]}
      />
    );
    const ring = screen.getByRole('img');
    expect(ring.getAttribute('aria-label')).toContain('Aktivne 3');
    expect(ring.getAttribute('aria-label')).toContain('Probne 1');
    expect(screen.getByText('4')).toBeTruthy();
  });
});

describe('Sparkline rendering cost', () => {
  it('is memoised: the dashboard re-renders on every count-up frame and a KPI line does not change with it', () => {
    expect((Sparkline as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });
});
