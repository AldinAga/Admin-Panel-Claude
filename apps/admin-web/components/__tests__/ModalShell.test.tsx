import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { InstallationCreateDialog } from '@/components/InstallationCreateDialog';
import { ModalShell } from '@/components/ModalShell';
import { OneTimeSecret } from '@/components/OneTimeSecret';
import { OperatorForm } from '@/components/OperatorForm';
import { OtpauthQr } from '@/components/OtpauthQr';
import { OwnerInviteDialog } from '@/components/OwnerInviteDialog';
import { RevokeDialog } from '@/components/RevokeDialog';
import { ThemeProvider } from '@/components/ThemeProvider';
import { ThemeModeSwitch } from '@/components/ThemeModeSwitch';

// One listener list per test, so a test can flip the (fake) operating-system theme and fire the change event.
let osDark = false;
let osListeners: Array<() => void> = [];
beforeEach(() => {
  osDark = false;
  osListeners = [];
  window.localStorage.clear();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-theme');
  window.matchMedia = ((q: string) => ({
    get matches() {
      return osDark;
    },
    media: q,
    addEventListener: (_: string, l: () => void) => osListeners.push(l),
    removeEventListener: (_: string, l: () => void) => {
      osListeners = osListeners.filter((x) => x !== l);
    },
  })) as unknown as typeof window.matchMedia;
});

const wrap = (ui: ReactElement) => (
  <QueryClientProvider client={new QueryClient()}>
    <ThemeProvider>{ui}</ThemeProvider>
  </QueryClientProvider>
);

const dialogs: Array<[string, ReactElement]> = [
  ['ConfirmDialog', <ConfirmDialog key="a" open title="Potvrda" message="Sigurno?" onConfirm={() => {}} onCancel={() => {}} />],
  ['FreshTotpDialog', <FreshTotpDialog key="b" open title="Kod" onConfirm={async () => {}} />],
  ['RevokeDialog', <RevokeDialog key="c" open onRevoke={async () => {}} onClose={() => {}} />],
  ['OperatorForm', <OperatorForm key="d" operator={null} onSubmit={async () => {}} onClose={() => {}} />],
  ['InstallationCreateDialog', <InstallationCreateDialog key="e" subscriptionId="s" deliveryKinds={['hosted']} onClose={() => {}} />],
  ['OwnerInviteDialog', <OwnerInviteDialog key="f" subscriptionId="s" onClose={() => {}} />],
  ['OneTimeSecret', <OneTimeSecret key="g" value="abc" onClose={() => {}} />],
  ['OtpauthQr', <OtpauthQr key="h" uri="otpauth://totp/x?secret=Y" onClose={() => {}} />],
];

describe('every dialog goes through ModalShell', () => {
  it.each(dialogs)('%s renders one glass card inside the shared backdrop', (_name, ui) => {
    render(wrap(ui));
    const backdrops = screen.getAllByTestId('modal-backdrop');
    expect(backdrops).toHaveLength(1);
    const dialog = within(backdrops[0]!).getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // The card is the project's glass surface, so the material lives in one stylesheet rule.
    expect(dialog).toHaveClass('glass');
    expect(dialog).toHaveClass('modal-card');
  });

  it('renders outside the page tree so an ancestor backdrop-filter cannot trap its position: fixed', () => {
    const { container } = render(wrap(<ConfirmDialog open title="T" message="m" onConfirm={() => {}} onCancel={() => {}} />));
    expect(container.querySelector('[data-testid="modal-backdrop"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="modal-backdrop"]')).not.toBeNull();
  });

  it('keeps focus on a control the dialog autofocused instead of stealing it for the card', () => {
    render(wrap(<FreshTotpDialog open title="Kod" onConfirm={async () => {}} />));
    expect(screen.getByLabelText(/kod iz aplikacije/i)).toHaveFocus();
  });

  it('moves focus into the card when nothing inside asked for it', () => {
    render(
      <ModalShell label="Prazno">
        <p>tekst</p>
      </ModalShell>
    );
    expect(screen.getByRole('dialog', { name: 'Prazno' })).toHaveFocus();
  });
});

// Review Focus 5: a theme change while a TOTP dialog is open must neither close it nor eat the typed code.
describe('theme change while a TOTP dialog is open', () => {
  function setup() {
    const onCancel = vi.fn();
    render(
      wrap(
        <>
          <ThemeModeSwitch />
          <FreshTotpDialog open title="Potvrda" onConfirm={async () => {}} onCancel={onCancel} />
        </>
      )
    );
    return onCancel;
  }

  it('survives an explicit pick on the switch', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText(/kod iz aplikacije/i), '123');
    // The backdrop would block a real pointer; the keyboard (arrow keys on the radiogroup) still reaches the switch.
    await user.click(screen.getByRole('radio', { name: 'Tamna tema' }));
    expect(document.documentElement).toHaveClass('dark');
    expect(screen.getByRole('dialog', { name: 'Potvrda' })).toBeInTheDocument();
    expect(screen.getByLabelText(/kod iz aplikacije/i)).toHaveValue('123');
  });

  it('survives the operating system flipping its colour scheme in Sistem mode', async () => {
    const user = userEvent.setup();
    const onCancel = setup();
    // Light is the default; the OS is only followed once Sistem is chosen.
    await user.click(screen.getByRole('radio', { name: 'Prati sistem' }));
    await user.type(screen.getByLabelText(/kod iz aplikacije/i), '4567');
    act(() => {
      osDark = true;
      osListeners.forEach((l) => l());
    });
    expect(document.documentElement).toHaveClass('dark');
    expect(screen.getByRole('dialog', { name: 'Potvrda' })).toBeInTheDocument();
    expect(screen.getByLabelText(/kod iz aplikacije/i)).toHaveValue('4567');
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe('ModalShell keyboard focus', () => {
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Otvori
        </button>
        {open && (
          <ModalShell label="Probni dijalog">
            <button type="button">Prvi</button>
            <input aria-label="Polje" />
            <button type="button" onClick={() => setOpen(false)}>
              Zatvori
            </button>
          </ModalShell>
        )}
      </>
    );
  }

  it('keeps Tab inside the dialog: from the last control it wraps to the first', async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    await user.click(screen.getByRole('button', { name: 'Otvori' }));
    screen.getByRole('button', { name: 'Zatvori' }).focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Prvi' })).toHaveFocus();
  });

  it('keeps Shift+Tab inside the dialog: from the first control it wraps to the last', async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    await user.click(screen.getByRole('button', { name: 'Otvori' }));
    screen.getByRole('button', { name: 'Prvi' }).focus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Zatvori' })).toHaveFocus();
  });

  it('enters the dialog from the card itself, in either direction', async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    await user.click(screen.getByRole('button', { name: 'Otvori' }));
    const card = screen.getByRole('dialog', { name: 'Probni dijalog' });
    card.focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Prvi' })).toHaveFocus();
    card.focus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Zatvori' })).toHaveFocus();
  });

  it('does not touch Tab between two controls in the middle', async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    await user.click(screen.getByRole('button', { name: 'Otvori' }));
    screen.getByRole('button', { name: 'Prvi' }).focus();
    await user.tab();
    expect(screen.getByLabelText('Polje')).toHaveFocus();
  });

  it('gives focus back to the control that opened it when it closes', async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    const opener = screen.getByRole('button', { name: 'Otvori' });
    await user.click(opener);
    expect(opener).not.toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Zatvori' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
});
