import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ModuleSwitches } from '@/components/ModuleSwitches';
import type { Catalogue } from '@/lib/schemas';

const mod = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  name: `Modul ${key}`,
  description: `Opis ${key}`,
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
    mod('fixed', { remoteToggle: false }),
    mod('legacy', { deprecated: true }),
    mod('needs_legacy', { dependsOn: ['legacy'] }),
  ],
  limitTypes: [],
  manifests: [],
};

// The switches are controlled, so tests drive them through a real stateful parent.
function Harness({
  initial = [],
  previous,
  locked,
  onChange,
}: {
  initial?: string[];
  previous?: string[];
  locked?: boolean;
  onChange?: (v: string[]) => void;
}) {
  const [value, setValue] = useState<string[]>(initial);
  return (
    <ModuleSwitches
      catalogue={catalogue}
      value={value}
      previous={previous}
      locked={locked}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
    />
  );
}

const sw = (key: string) => screen.getByRole('switch', { name: new RegExp(`^Modul ${key}$`) });

describe('ModuleSwitches', () => {
  it('shows one row per offered module with name, description and an On/Off state', () => {
    render(<Harness initial={['orders']} />);
    expect(sw('orders')).toBeChecked();
    expect(sw('kds')).not.toBeChecked();
    expect(screen.getByText('Opis kds')).toBeInTheDocument();
    expect(screen.getAllByText('Uključen').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Isključen').length).toBeGreaterThan(0);
  });

  it('a core module is On and locked, labelled as the core, and never reported as a change', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    expect(sw('base')).toBeChecked();
    expect(sw('base')).toBeDisabled();
    expect(screen.getByText('jezgro')).toBeInTheDocument();
    fireEvent.click(sw('base'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('switching a module on emits it; switching it off removes it', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(sw('orders'));
    expect(onChange).toHaveBeenLastCalledWith(['orders']);
    expect(sw('orders')).toBeChecked();
    fireEvent.click(sw('orders'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('switching on a module also switches on what it depends on, transitively, and says why', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(sw('bump'));
    expect(onChange).toHaveBeenLastCalledWith(['bump', 'kds', 'orders']);
    expect(screen.getByText(/uključen jer ga traži Modul bump/)).toBeInTheDocument();
    expect(screen.getByText(/uključen jer ga traži Modul kds/)).toBeInTheDocument();
  });

  it('refuses to switch off a module that a switched-on module needs, with a message naming the dependant', () => {
    const onChange = vi.fn();
    render(<Harness initial={['bump', 'kds', 'orders']} onChange={onChange} />);
    fireEvent.click(sw('kds'));
    expect(onChange).not.toHaveBeenCalled();
    expect(sw('kds')).toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('Modul kds');
    expect(screen.getByRole('alert')).toHaveTextContent('Modul bump');
  });

  it('a module that cannot be toggled remotely is locked in its current state and says it changes through the plan only', () => {
    const onChange = vi.fn();
    render(<Harness initial={['fixed']} onChange={onChange} />);
    expect(sw('fixed')).toBeChecked();
    expect(sw('fixed')).toBeDisabled();
    expect(screen.getByText('menja se samo kroz plan')).toBeInTheDocument();
    fireEvent.click(sw('fixed'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a locked-off remoteToggle=false module stays Off and disabled too', () => {
    render(<Harness />);
    expect(sw('fixed')).not.toBeChecked();
    expect(sw('fixed')).toBeDisabled();
  });

  it('hides a retired module unless the rights as they stand today include it; then it can be switched off', () => {
    const { unmount } = render(<Harness />);
    expect(screen.queryByRole('switch', { name: /^Modul legacy$/ })).toBeNull();
    unmount();
    const onChange = vi.fn();
    render(<Harness initial={['legacy']} previous={['legacy']} onChange={onChange} />);
    expect(screen.getByText('povučen')).toBeInTheDocument();
    fireEvent.click(sw('legacy'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('refuses to switch on a module that needs a retired module', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(sw('needs_legacy'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('povučenog');
  });

  it('locked disables every switch', () => {
    render(<Harness locked initial={['orders']} />);
    for (const s of screen.getAllByRole('switch')) expect(s).toBeDisabled();
  });

  describe('liquid toggle', () => {
    it('is drawn as the prototype toggle: a .toggle button holding a .toggle-knob, .on when the module is On', () => {
      render(<Harness initial={['orders']} />);
      expect(sw('orders')).toHaveClass('toggle', 'on');
      expect(sw('kds')).toHaveClass('toggle');
      expect(sw('kds')).not.toHaveClass('on');
      expect(sw('orders').querySelector('.toggle-knob')).not.toBeNull();
    });

    it('stretches the knob while it travels (.moving) and settles afterwards', () => {
      vi.useFakeTimers();
      try {
        render(<Harness />);
        fireEvent.click(sw('orders'));
        expect(sw('orders')).toHaveClass('on', 'moving');
        act(() => {
          vi.advanceTimersByTime(400);
        });
        expect(sw('orders')).not.toHaveClass('moving');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not stretch a switch that refused to move', () => {
      render(<Harness initial={['bump', 'kds', 'orders']} />);
      fireEvent.click(sw('kds'));
      expect(sw('kds')).not.toHaveClass('moving');
    });
  });

  describe('the handler guard behind the disabled attribute', () => {
    // A disabled <button> never receives a click, so clicking it proves only the attribute. The guard in toggle() is
    // the second line of defence (a stale DOM, a future change that drops `disabled`), so these tests call the
    // handler React attached to the button directly, the way a click on an enabled one would.
    function clickHandler(el: HTMLElement): () => void {
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps'));
      const props = (key ? (el as unknown as Record<string, { onClick?: () => void }>)[key] : undefined) ?? {};
      if (!props.onClick) throw new Error('the switch has no onClick handler to call');
      return props.onClick;
    }

    it('never reports a change for a core module, even when its switch is clicked through', () => {
      const onChange = vi.fn();
      render(<Harness onChange={onChange} />);
      expect(sw('base')).toBeDisabled();
      act(() => clickHandler(sw('base'))());
      expect(onChange).not.toHaveBeenCalled();
    });

    it('never reports a change for a plan-only (remoteToggle=false) module, in either state', () => {
      const onChange = vi.fn();
      const { unmount } = render(<Harness onChange={onChange} />);
      expect(sw('fixed')).toBeDisabled();
      act(() => clickHandler(sw('fixed'))());
      expect(onChange).not.toHaveBeenCalled();
      unmount();
      // The same module already On (granted by the plan): switching it Off here is refused as well.
      render(<Harness initial={['fixed']} onChange={onChange} />);
      act(() => clickHandler(sw('fixed'))());
      expect(onChange).not.toHaveBeenCalled();
    });
  });
});
