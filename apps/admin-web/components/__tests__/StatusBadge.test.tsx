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
});
