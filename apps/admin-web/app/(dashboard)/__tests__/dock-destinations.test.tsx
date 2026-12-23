import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// The dock links to ?new=1 (clients) and ?action=invite|installation (subscription). These tests pin what the PAGES
// do with those markers: open only for an operator who may, wait while `me` is unknown, and drop the marker.
let search = '';
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'sub-1' }),
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/here',
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

let me: { permissions: string[] } | undefined;
vi.mock('@/hooks/useMe', () => ({ useMe: () => ({ data: me }) }));

const idle = { data: undefined, isLoading: false, error: null, refetch: vi.fn(), isFetching: false };
vi.mock('@/hooks/useClients', () => ({
  useClients: () => ({ ...idle, data: { items: [], nextCursor: null } }),
  useCreateClient: () => ({ mutateAsync: vi.fn() }),
  useClient: () => ({ ...idle, data: { name: 'Hotel' } }),
}));
vi.mock('@/components/ClientForm', () => ({ default: () => <div data-testid="client-form" /> }));

const detail = { id: 'sub-1', clientId: 'c-1', productId: 'p-1', planId: 'pl-1', status: 'active', effective: { modules: [], limits: {}, grantDrifted: false } };
vi.mock('@/hooks/useSubscriptions', () => ({
  useSubscription: () => ({ ...idle, data: detail }),
  useUpdateSubscription: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@/hooks/useProducts', () => ({
  useProduct: () => ({ ...idle, data: { name: 'Hotel', deliveryKinds: ['hosted'] } }),
  useCatalogue: () => ({ ...idle }),
  usePlans: () => ({ ...idle, data: { items: [] } }),
}));
vi.mock('@/hooks/useInstallations', () => ({
  useSubscriptionInstallations: () => ({ ...idle, data: { items: [] } }),
}));
vi.mock('@/components/SubscriptionForm', () => ({ default: () => <div /> }));
vi.mock('@/components/OwnerInviteDialog', () => ({ OwnerInviteDialog: () => <div data-testid="invite-dialog" /> }));
vi.mock('@/components/InstallationCreateDialog', () => ({ InstallationCreateDialog: () => <div data-testid="installation-dialog" /> }));

import ClientsPage from '@/app/(dashboard)/clients/page';
import SubscriptionPage from '@/app/(dashboard)/subscriptions/[id]/page';

beforeEach(() => {
  replace.mockReset();
  search = '';
  me = undefined;
});

// A beat for effects to settle when the assertion is that nothing happens.
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('clients page, ?new=1 from the dock', () => {
  beforeEach(() => {
    search = 'new=1';
  });

  it('opens the create form for an operator with client.write and drops the marker', async () => {
    me = { permissions: ['client.write'] };
    render(<ClientsPage />);
    expect(await screen.findByTestId('client-form')).toBeInTheDocument();
    expect(replace).toHaveBeenCalledWith('/here');
  });

  it('does not open the form without client.write, but still drops the marker', async () => {
    me = { permissions: ['client.read'] };
    render(<ClientsPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/here'));
    expect(screen.queryByTestId('client-form')).not.toBeInTheDocument();
  });

  it('waits while me is unknown: nothing opens and the marker stays', async () => {
    me = undefined;
    render(<ClientsPage />);
    await settle();
    expect(screen.queryByTestId('client-form')).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('does nothing without the marker', async () => {
    search = '';
    me = { permissions: ['client.write'] };
    render(<ClientsPage />);
    await settle();
    expect(screen.queryByTestId('client-form')).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe.each([
  ['invite', 'invite-dialog', 'subscription.write'],
  ['installation', 'installation-dialog', 'installation.create'],
])('subscription page, ?action=%s from the dock', (action, testId, permission) => {
  beforeEach(() => {
    search = `action=${action}`;
  });

  it('opens the dialog for a permitted operator and drops the marker', async () => {
    me = { permissions: [permission] };
    render(<SubscriptionPage />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(replace).toHaveBeenCalledWith('/here');
  });

  it('does not open it for an operator without the permission, but still drops the marker', async () => {
    me = { permissions: ['client.read'] };
    render(<SubscriptionPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/here'));
    expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
  });

  it('waits while me is unknown: nothing opens and the marker stays', async () => {
    me = undefined;
    render(<SubscriptionPage />);
    await settle();
    expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });
});
