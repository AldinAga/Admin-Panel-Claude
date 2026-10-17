export type RingTone = 'ok' | 'accent' | 'warn' | 'danger';
export interface RingPart {
  label: string;
  value: number;
  tone: RingTone;
}

const COLOR: Record<RingTone, string> = {
  ok: 'var(--ok)',
  accent: 'var(--accent)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
};

// r = 100 / (2 * PI), so the circumference is exactly 100 and a part's dash length is simply its percentage.
const RADIUS = 15.9155;

/**
 * Donut of parts that add up to a total, with a legend. The ring is one `role="img"` whose name lists every
 * part, so the figures are readable without seeing it. When the total is zero there is nothing to divide
 * (0/0 would be NaN) and an empty ring would look like a loading glitch, so the card says so in words.
 */
export function StatusRing({ parts, emptyMessage = 'Još nema podataka' }: { parts: RingPart[]; emptyMessage?: string }) {
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  if (total <= 0) return <p className="chart-empty">{emptyMessage}</p>;

  let consumed = 0;
  const arcs = parts
    .filter((p) => p.value > 0)
    .map((p) => {
      const length = (p.value / total) * 100;
      // Start at 12 o'clock (offset 25) and walk clockwise.
      const arc = { ...p, length, offset: 25 - consumed };
      consumed += length;
      return arc;
    });
  const name = `Stanje pretplata, ukupno ${total}: ${parts.map((p) => `${p.label} ${p.value}`).join(', ')}`;

  return (
    <div className="ring-wrap">
      <svg width="150" height="150" viewBox="0 0 42 42" role="img" aria-label={name} className="ring-svg">
        <circle cx="21" cy="21" r={RADIUS} fill="none" stroke="var(--edge-soft)" strokeWidth="5" />
        {arcs.map((a) => (
          <circle
            key={a.label}
            cx="21"
            cy="21"
            r={RADIUS}
            fill="none"
            stroke={COLOR[a.tone]}
            strokeWidth="5"
            strokeDasharray={`${a.length.toFixed(2)} ${(100 - a.length).toFixed(2)}`}
            strokeDashoffset={a.offset.toFixed(2)}
          />
        ))}
        <text x="21" y="23.2" textAnchor="middle" fill="currentColor" fontSize="7" fontWeight="700" className="tabular">
          {total}
        </text>
      </svg>
      <ul className="legend" aria-hidden="true">
        {parts.map((p) => (
          <li key={p.label}>
            <span className="legend-dot" style={{ background: COLOR[p.tone] }} />
            {p.label} <b className="tabular">{p.value}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
