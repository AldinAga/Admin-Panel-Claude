import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OneTimeSecret } from '@/components/OneTimeSecret';

describe('OneTimeSecret', () => {
  it('shows the value with the warning and copies it', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    render(<OneTimeSecret value="ACT-1234" onClose={vi.fn()} />);
    expect(screen.getByText('ACT-1234')).toBeInTheDocument();
    expect(screen.getByText(/prikazuje se samo jednom/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /kopiraj/i }));
    expect(writeText).toHaveBeenCalledWith('ACT-1234');
    expect(await screen.findByRole('button', { name: 'Kopirano' })).toBeInTheDocument();
  });

  it('renders a backdrop and the secret inside a dialog', () => {
    render(<OneTimeSecret value="ACT-1234" label="Servisni token" onClose={vi.fn()} />);
    const backdrop = screen.getByTestId('modal-backdrop');
    const dialog = screen.getByRole('dialog', { name: 'Servisni token' });
    expect(backdrop).toContainElement(dialog);
    expect(dialog).toContainElement(screen.getByText('ACT-1234'));
    expect(dialog).toHaveFocus();
  });

  it('copies through the execCommand fallback on plain HTTP', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    document.execCommand = vi.fn(() => true);
    render(<OneTimeSecret value="ACT-1234" onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /kopiraj/i }));
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(await screen.findByRole('button', { name: 'Kopirano' })).toBeInTheDocument();
  });

  it('shows the manual-copy message and selects the text when copying fails', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    document.execCommand = vi.fn(() => false);
    render(<OneTimeSecret value="ACT-1234" onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /kopiraj/i }));
    expect(await screen.findByText(/Kopiranje nije uspelo — označite tekst i kopirajte ručno \(Ctrl\+C\)/)).toBeInTheDocument();
    expect(window.getSelection()?.toString()).toBe('ACT-1234');
    expect(screen.getByRole('button', { name: 'Kopiraj' })).toBeInTheDocument();
  });

  it('does not show the value again after closing and re-rendering the parent', async () => {
    const user = userEvent.setup();
    function Parent() {
      const [, force] = useState(0);
      const [open, setOpen] = useState(true);
      return (
        <div>
          <button onClick={() => force((n) => n + 1)}>rerender</button>
          {open && <OneTimeSecret value="ACT-1234" onClose={() => setOpen(false)} />}
        </div>
      );
    }
    render(<Parent />);
    await user.click(screen.getByRole('button', { name: /zatvori/i }));
    await user.click(screen.getByRole('button', { name: 'rerender' }));
    expect(screen.queryByText('ACT-1234')).toBeNull();
  });

  it('stays hidden after being dismissed even if the parent keeps it mounted', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<OneTimeSecret value="ACT-1234" onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /zatvori/i }));
    expect(screen.queryByText('ACT-1234')).toBeNull();
    rerender(<OneTimeSecret value="ACT-1234" onClose={vi.fn()} />);
    expect(screen.queryByText('ACT-1234')).toBeNull();
  });
});
