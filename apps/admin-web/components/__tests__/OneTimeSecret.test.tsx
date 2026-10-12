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
    render(<OneTimeSecret value="ACT-1234" onClose={vi.fn()} />);
    expect(screen.getByText('ACT-1234')).toBeInTheDocument();
    expect(screen.getByText(/prikazuje se samo jednom/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /kopiraj/i }));
    expect(writeText).toHaveBeenCalledWith('ACT-1234');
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
