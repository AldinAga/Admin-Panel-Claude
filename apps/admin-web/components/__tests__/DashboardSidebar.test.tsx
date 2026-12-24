import { render, screen, within } from '@testing-library/react';
import { Users } from 'lucide-react';
import DashboardSidebar, { navigationItems } from '@/components/DashboardSidebar';

vi.mock('next/navigation', () => ({ usePathname: () => '/clients/abc' }));

describe('DashboardSidebar', () => {
  it('lists exactly the seventeen sections, in order, with their routes', () => {
    render(<DashboardSidebar />);
    const links = within(screen.getByRole('navigation', { name: 'Glavna navigacija' })).getAllByRole('link');

    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Kontrolna tabla', '/dashboard'],
      ['Klijenti', '/clients'],
      ['Fakture', '/invoices'],
      ['Uplate', '/payments'],
      ['Uvoz izvoda', '/bank-imports'],
      ['Proizvodi', '/products'],
      ['Instalacije', '/installations'],
      ['Flota', '/fleet'],
      ['Izdanja', '/releases'],
      ['Prijave rušenja', '/crash-reports'],
      ['Ključevi', '/keys'],
      ['Operateri', '/operators'],
      ['MCP ključevi', '/mcp-keys'],
      ['Red događaja', '/outbox'],
      ['Demo restorani', '/demo-restorani'],
      ['Audit', '/audit'],
      ['Podešavanja', '/settings'],
    ]);
  });

  it('gates the three phase 3 sections on the permission that reads their data', () => {
    const byHref = Object.fromEntries(navigationItems.map((i) => [i.href, i.permission]));
    expect(navigationItems.length).toBeGreaterThanOrEqual(10);
    expect(byHref['/fleet']).toBe('installation.read');
    expect(byHref['/installations']).toBe('installation.read');
    expect(byHref['/releases']).toBe('product.read');
    expect(byHref['/crash-reports']).toBe('installation.read');
  });

  it('gates the three billing sections: reads on client.read, bank import on invoice.write', () => {
    const byHref = Object.fromEntries(navigationItems.map((i) => [i.href, i.permission]));
    expect(navigationItems.length).toBeGreaterThanOrEqual(13);
    expect(byHref['/invoices']).toBe('client.read');
    expect(byHref['/payments']).toBe('client.read');
    expect(byHref['/bank-imports']).toBe('invoice.write');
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

  it('is the pill navigation (and phone drawer), not the pre-redesign panel', () => {
    render(<DashboardSidebar />);
    const aside = screen.getByRole('complementary', { name: 'Bočni meni' });
    expect(aside).toHaveClass('shell-side');
    expect(aside).not.toHaveClass('glass-panel');
  });

  it('marks the active pill with its class as well as aria-current', () => {
    render(<DashboardSidebar />);
    expect(screen.getByRole('link', { name: 'Klijenti' })).toHaveClass('nav-link-active');
    expect(screen.getByRole('link', { name: 'Proizvodi' })).not.toHaveClass('nav-link-active');
  });
});
