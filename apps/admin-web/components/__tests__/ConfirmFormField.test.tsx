import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { FormField } from '@/components/FormField';

describe('ConfirmDialog', () => {
  it('confirms once on a double click and cancels', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((r) => (release = r)));
    const onCancel = vi.fn();
    render(<ConfirmDialog open title="Opoziv" message="Sigurno?" onConfirm={onConfirm} onCancel={onCancel} />);
    expect(screen.getByRole('dialog')).toHaveTextContent('Sigurno?');
    await user.dblClick(screen.getByRole('button', { name: /potvrdi/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    release();
    await user.click(screen.getByRole('button', { name: /otkaži/i }));
    expect(onCancel).toHaveBeenCalled();
  });
  it('renders nothing when closed', () => {
    render(<ConfirmDialog open={false} title="t" message="m" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('FormField', () => {
  it('labels the control and shows the error linked to it', () => {
    render(
      <FormField label="Naziv" error="Obavezno polje.">
        {(props) => <input {...props} />}
      </FormField>
    );
    const input = screen.getByLabelText('Naziv');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Obavezno polje.');
    expect(input.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  });
  it('has no alert without an error', () => {
    render(<FormField label="Naziv">{(props) => <input {...props} />}</FormField>);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
