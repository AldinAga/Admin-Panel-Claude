import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ModulePicker } from '@/components/ModulePicker';
import type { Catalogue } from '@/lib/schemas';

const mod = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  name: `Modul ${key}`,
  description: null,
  dependsOn: [] as string[],
  core: false,
  remoteToggle: true,
  deprecated: false,
  ...over,
});

const catalogue: Catalogue = {
  modules: [
    mod('base', { core: true }),
    mod('orders'),
    mod('kds', { dependsOn: ['orders'] }),
    mod('bump', { dependsOn: ['kds'] }),
    mod('legacy', { deprecated: true }),
    mod('needs_legacy', { dependsOn: ['legacy'] }),
  ],
  limitTypes: [],
  manifests: [],
};

// The picker is controlled, so tests drive it through a real stateful parent.
function Harness({ initial = [], previous, onChange }: { initial?: string[]; previous?: string[]; onChange?: (v: string[]) => void }) {
  const [value, setValue] = useState<string[]>(initial);
  return (
    <ModulePicker
      catalogue={catalogue}
      value={value}
      previous={previous}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
    />
  );
}

const box = (key: string) => screen.getByRole('checkbox', { name: new RegExp(`Modul ${key}\\b`) }) as HTMLInputElement;

describe('ModulePicker', () => {
  it('checks the dependencies of a checked module, transitively, and says why', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(box('bump'));
    expect(box('bump').checked).toBe(true);
    expect(box('kds').checked).toBe(true);
    expect(box('orders').checked).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(['bump', 'kds', 'orders']);
    expect(screen.getByText(/potreban za Modul bump/)).toBeTruthy();
    expect(screen.getByText(/potreban za Modul kds/)).toBeTruthy();
  });

  it('keeps the core module checked and disabled, and never reports it as a change', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    expect(box('base').checked).toBe(true);
    expect(box('base').disabled).toBe(true);
    fireEvent.click(box('base'));
    expect(onChange).not.toHaveBeenCalled();
    expect(box('base').checked).toBe(true);
  });

  it('refuses to uncheck a module a checked module depends on, and warns', () => {
    const onChange = vi.fn();
    render(<Harness initial={['kds', 'orders']} onChange={onChange} />);
    fireEvent.click(box('orders'));
    expect(onChange).not.toHaveBeenCalled();
    expect(box('orders').checked).toBe(true);
    expect(screen.getByRole('alert').textContent).toMatch(/Modul orders.*Modul kds/);
    // Removing the dependent first makes the dependency removable.
    fireEvent.click(box('kds'));
    fireEvent.click(box('orders'));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not offer a deprecated module unless it is already granted', () => {
    const { unmount } = render(<Harness />);
    expect(screen.queryByRole('checkbox', { name: /Modul legacy/ })).toBeNull();
    unmount();

    render(<Harness initial={['legacy']} previous={['legacy']} />);
    expect(box('legacy').checked).toBe(true);
    fireEvent.click(box('legacy'));
    expect(box('legacy').checked).toBe(false);
  });

  it('does not silently add a retired dependency: it refuses and says why', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(box('needs_legacy'));
    expect(onChange).not.toHaveBeenCalled();
    expect(box('needs_legacy').checked).toBe(false);
    expect(screen.getByRole('alert').textContent).toMatch(/Modul needs_legacy.*povučen.*Modul legacy/);
  });

  it('adds a retired dependency that is already granted', () => {
    const onChange = vi.fn();
    render(<Harness previous={['legacy']} onChange={onChange} />);
    fireEvent.click(box('needs_legacy'));
    expect(onChange).toHaveBeenLastCalledWith(['legacy', 'needs_legacy']);
  });
});
