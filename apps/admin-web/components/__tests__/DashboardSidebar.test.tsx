import { render, screen, within } from '@testing-library/react';
import { Users } from 'lucide-react';
import DashboardSidebar from '@/components/DashboardSidebar';

vi.mock('next/navigation', () => ({ usePathname: () => '/clients/abc' }));

describe('DashboardSidebar', () => {
  it('lists exactly the seven sections, in order, with their routes', () => {
    render(<DashboardSidebar />);
    const links = within(screen.getByRole('navigation', { name: 'Glavna navigacija' })).getAllByRole('link');

    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Kontrolna tabla', '/dashboard'],
      ['Klijenti', '/clients'],
      ['Proizvodi', '/products'],
      ['Ključevi', '/keys'],
      ['Operateri', '/operators'],
      ['Red događaja', '/outbox'],
      ['Audit', '/audit'],
    ]);
  });

  it('marks the section containing the current path as active', () => {
    render(<DashboardSidebar />);
    expect(screen.getByRole('link', { name: 'Klijenti' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Proizvodi' })).not.toHaveAttribute('aria-current');
  });

  it('renders only the items it is given, so permissions can filter them later', () => {
    render(<DashboardSidebar items={[{ label: 'Audit', href: '/audit', icon: Users }]} />);
    const nav = screen.getByRole('navigation', { name: 'Glavna navigacija' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent)
    ).toEqual(['Audit']);
  });

  it('is a glass card, not the pre-redesign panel', () => {
    render(<DashboardSidebar />);
    const aside = screen.getByRole('complementary', { name: 'Bočni meni' });
    expect(aside).toHaveClass('glass');
    expect(aside).not.toHaveClass('glass-panel');
  });

  it('marks the active item with the glass-strong highlight class as well as aria-current', () => {
    render(<DashboardSidebar />);
    expect(screen.getByRole('link', { name: 'Klijenti' })).toHaveClass('nav-link-active');
    expect(screen.getByRole('link', { name: 'Proizvodi' })).not.toHaveClass('nav-link-active');
  });
});
