import { render, screen } from '@testing-library/react';
import { StatusBadge } from '@/components/StatusBadge';

describe('StatusBadge', () => {
  it('shows the Serbian label for a known status code', () => {
    render(<StatusBadge status="revoked" />);
    expect(screen.getByText('Opozvana')).toBeInTheDocument();
  });

  it('falls back to the raw code instead of hiding an unknown status', () => {
    render(<StatusBadge status="something_new" />);
    expect(screen.getByText('something_new')).toBeInTheDocument();
  });

  it('states the status in words and exposes its tone as an attribute, so colour is never the only signal', () => {
    render(<StatusBadge status="revoked" />);
    const badge = screen.getByText('Opozvana');
    expect(badge).toHaveClass('status-badge');
    expect(badge).toHaveAttribute('data-tone', 'bad');
  });
});
