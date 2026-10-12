import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataState } from '@/components/DataState';
import { ApiError } from '@/lib/api';

describe('DataState', () => {
  it('shows a loading indicator and no children while loading', () => {
    render(
      <DataState isLoading error={null} isEmpty={false}>
        <p>sadržaj</p>
      </DataState>
    );
    expect(screen.getByRole('status')).toHaveTextContent('Učitavanje');
    expect(screen.queryByText('sadržaj')).not.toBeInTheDocument();
  });

  it('shows the empty message for an empty list', () => {
    render(
      <DataState isLoading={false} error={null} isEmpty emptyMessage="Nema klijenata.">
        <p>sadržaj</p>
      </DataState>
    );
    expect(screen.getByText('Nema klijenata.')).toBeInTheDocument();
    expect(screen.queryByText('sadržaj')).not.toBeInTheDocument();
  });

  it('shows the error message as received, as an alert distinct from the empty state', async () => {
    const onRetry = vi.fn();
    render(
      <DataState isLoading={false} error={new Error('Servis nije dostupan')} isEmpty onRetry={onRetry}>
        <p>sadržaj</p>
      </DataState>
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Servis nije dostupan');
    expect(screen.queryByText('Nema podataka.')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Pokušaj ponovo' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders children once data is there', () => {
    render(
      <DataState isLoading={false} error={null} isEmpty={false}>
        <p>sadržaj</p>
      </DataState>
    );
    expect(screen.getByText('sadržaj')).toBeInTheDocument();
  });

  it('says "Nemate dozvolu" instead of the raw message for a 403, without a retry button', () => {
    render(
      <DataState isLoading={false} error={new ApiError(403, 'forbidden', 'Zabranjeno.')} isEmpty={false} onRetry={() => {}}>
        <p>sadržaj</p>
      </DataState>
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Nemate dozvolu');
    expect(screen.queryByText('Zabranjeno.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pokušaj ponovo' })).not.toBeInTheDocument();
  });

  it('still shows the raw message for other API errors', () => {
    render(
      <DataState isLoading={false} error={new ApiError(500, 'boom', 'Baza nije dostupna.')} isEmpty={false}>
        <p>sadržaj</p>
      </DataState>
    );
    expect(screen.getByText('Baza nije dostupna.')).toBeInTheDocument();
  });
});
