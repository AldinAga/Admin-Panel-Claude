import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InstallationsList } from '@/components/dashboard/InstallationsList';
import type { InstallationListItem } from '@/lib/schemas';

const row = (over: Partial<InstallationListItem>): InstallationListItem => ({
  id: 'i1',
  subscriptionId: 's1',
  clientId: 'c1',
  clientName: 'Klijent',
  productKey: 'pos',
  kind: 'on_prem',
  name: null,
  status: 'active',
  version: '1.0.0',
  releaseChannel: 'stable',
  lastHeartbeatAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  createdAt: '2026-10-01T10:00:00.000Z',
  latestRevision: 1,
  latestValidUntil: null,
  silent: false,
  ...over,
});

const li = (name: string) => screen.getByText(name).closest('li')!;

// Review I3: the list shows the server's verdict (D1) and never recomputes it from timestamps.
describe('InstallationsList silent flag', () => {
  it('a hosted installation with no heartbeat for days is not shown as silent', () => {
    render(<InstallationsList items={[row({ clientName: 'Hosted', kind: 'hosted', lastHeartbeatAt: null, createdAt: '2026-01-01T00:00:00.000Z', silent: false })]} />);
    expect(li('Hosted').getAttribute('data-tone')).toBe('ok');
    expect(li('Hosted').textContent).not.toContain('utihnula');
  });

  it('an installation created long ago but activated minutes ago is not silent', () => {
    render(<InstallationsList items={[row({ clientName: 'Nova', lastHeartbeatAt: null, createdAt: '2026-11-01T00:00:00.000Z', silent: false })]} />);
    expect(li('Nova').getAttribute('data-tone')).toBe('ok');
    expect(li('Nova').textContent).not.toContain('utihnula');
  });

  it('the server flag drives the tone and the words, whatever the timestamps say', () => {
    render(<InstallationsList items={[row({ clientName: 'Tiha', silent: true })]} />);
    expect(li('Tiha').getAttribute('data-tone')).toBe('warning');
    expect(li('Tiha').textContent).toContain('utihnula');
  });
});
