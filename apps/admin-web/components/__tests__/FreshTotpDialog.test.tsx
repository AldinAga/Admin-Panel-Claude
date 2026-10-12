import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { ApiError } from '@/lib/api';

describe('FreshTotpDialog', () => {
  it('sends the code once on a double click', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((r) => (release = r)));
    render(<FreshTotpDialog open title="Opoziv" onConfirm={onConfirm} />);
    await user.type(screen.getByLabelText(/kod/i), '123456');
    const button = screen.getByRole('button', { name: /potvrdi/i });
    await user.dblClick(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith('123456');
    expect(button).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByLabelText(/kod/i)).toHaveValue(''));
  });

  it('ignores a second submit that lands before the disabled state has rendered', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn(() => new Promise<void>(() => {}));
    render(<FreshTotpDialog open title="T" onConfirm={onConfirm} />);
    await user.type(screen.getByLabelText(/kod/i), '123456');
    const form = screen.getByRole('dialog');
    // Both events inside one act(): React batches them, so no re-render separates the two submits.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('keeps the button disabled until six digits are entered and ignores non-digits', async () => {
    const user = userEvent.setup();
    render(<FreshTotpDialog open title="T" onConfirm={vi.fn()} />);
    const button = screen.getByRole('button', { name: /potvrdi/i });
    await user.type(screen.getByLabelText(/kod/i), '12a34');
    expect(screen.getByLabelText(/kod/i)).toHaveValue('1234');
    expect(button).toBeDisabled();
  });

  it('shows the totp_required message and stays open for a new code', async () => {
    const user = userEvent.setup();
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(401, 'totp_required', 'Kod nije ispravan.'))
      .mockResolvedValueOnce(undefined);
    render(<FreshTotpDialog open title="T" onConfirm={onConfirm} />);
    await user.type(screen.getByLabelText(/kod/i), '111111');
    await user.click(screen.getByRole('button', { name: /potvrdi/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Kod nije ispravan.');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText(/kod/i)).toHaveValue('');
    await user.type(screen.getByLabelText(/kod/i), '222222');
    await user.click(screen.getByRole('button', { name: /potvrdi/i }));
    expect(onConfirm).toHaveBeenNthCalledWith(2, '222222');
  });

  it('forgets the error and the typed code when it is closed and opened again', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockRejectedValue(new ApiError(401, 'totp_required', 'Kod nije ispravan.'));
    const { rerender } = render(<FreshTotpDialog open title="T" onConfirm={onConfirm} />);
    await user.type(screen.getByLabelText(/kod/i), '111111');
    await user.click(screen.getByRole('button', { name: /potvrdi/i }));
    await screen.findByRole('alert');
    await user.type(screen.getByLabelText(/kod/i), '22');
    rerender(<FreshTotpDialog open={false} title="T" onConfirm={onConfirm} />);
    rerender(<FreshTotpDialog open title="T" onConfirm={onConfirm} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText(/kod/i)).toHaveValue('');
  });

  it('renders nothing when closed', () => {
    render(<FreshTotpDialog open={false} title="T" onConfirm={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
