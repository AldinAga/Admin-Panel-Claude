import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Pagination } from '@/components/Pagination';

describe('Pagination', () => {
  it('disables "Sledeća" when there is no next cursor', () => {
    render(<Pagination nextCursor={null} canGoBack={false} onNext={vi.fn()} onPrevious={vi.fn()} label="Klijenti" />);
    expect(screen.getByRole('button', { name: 'Sledeća' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Prethodna' })).toBeDisabled();
  });

  it('hands the next cursor back when "Sledeća" is pressed', async () => {
    const onNext = vi.fn();
    render(<Pagination nextCursor="cur-2" canGoBack onNext={onNext} onPrevious={vi.fn()} label="Klijenti" />);
    await userEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    expect(onNext).toHaveBeenCalledWith('cur-2');
    expect(screen.getByRole('button', { name: 'Prethodna' })).toBeEnabled();
  });

  it('locks both buttons while a page is loading', () => {
    render(<Pagination nextCursor="cur-2" canGoBack onNext={vi.fn()} onPrevious={vi.fn()} isFetching label="Klijenti" />);
    expect(screen.getByRole('button', { name: 'Sledeća' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Prethodna' })).toBeDisabled();
  });
});
