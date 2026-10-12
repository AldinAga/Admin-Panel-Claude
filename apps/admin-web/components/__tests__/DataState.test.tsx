import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataState } from '@/components/DataState';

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
});
