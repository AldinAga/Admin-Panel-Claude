import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ClientForm } from '@/components/ClientForm';
import { ApiError } from '@/lib/api';

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('ClientForm', () => {
  it('shows invalid_pib under the PIB field and keeps what was typed', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(422, 'invalid_pib', 'PIB mora imati tačno 9 cifara.'));
    render(<ClientForm submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Kafana');
    fill('PIB', '123');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));

    const alert = await screen.findByText('PIB mora imati tačno 9 cifara.');
    expect(screen.getByLabelText('PIB').getAttribute('aria-describedby')).toBe(alert.id);
    expect(screen.getByLabelText('PIB').getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByLabelText('Naziv') as HTMLInputElement).value).toBe('Kafana');
  });

  it('shows an unmapped error code as a form-level alert with the API message as received', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(422, 'something_new', 'Nešto neočekivano.'));
    render(<ClientForm submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Kafana');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    const alert = await screen.findByText('Nešto neočekivano.');
    expect(alert.closest('[role="alert"]')).toBeTruthy();
    expect(screen.getByLabelText('PIB').getAttribute('aria-invalid')).toBeNull();
  });

  it('submits the same values once when Sačuvaj is hit twice before React re-renders', async () => {
    let release: () => void = () => {};
    const onSubmit = vi.fn().mockReturnValue(new Promise<void>((resolve) => (release = resolve)));
    render(<ClientForm submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Kafana');
    const button = screen.getByRole('button', { name: 'Sačuvaj' });
    // Both clicks inside one act(): the disabled state cannot have rendered between them, so only a ref guard holds.
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Sačuvaj' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('requires a name before submitting', () => {
    const onSubmit = vi.fn();
    render(<ClientForm submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Naziv je obavezan.')).toBeTruthy();
  });
});
