'use client';

import { Suspense, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { KeyRound, Lock, Mail } from 'lucide-react';
import { z } from 'zod';
import { apiRequest, ApiError } from '@/lib/api';
import { safeNext } from '@/lib/safe-next';
import { FormField } from '@/components/FormField';
import { GlassCard } from '@/components/glass/GlassCard';
import LoginBackdrop from '@/components/LoginBackdrop';

const TOTP_FORMAT = /^\d{6}$/;
const loginResponseSchema = z.object({ expiresAt: z.string(), absoluteExpiresAt: z.string() });

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [totpError, setTotpError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setError(null);
    // The form is noValidate (so our own Serbian messages show, not the browser's), which also
    // skipped the pattern check: a short code reached the API and spent a login-throttle attempt.
    if (!TOTP_FORMAT.test(totp)) {
      setTotpError('Unesite šestocifreni kod iz aplikacije.');
      return;
    }
    setTotpError(null);
    setPending(true);
    try {
      await apiRequest('POST', '/api/auth/login', {
        body: { email, password, totp },
        schema: loginResponseSchema,
      });
      // Stay in the pending state through the navigation so the form cannot be submitted twice.
      router.replace(safeNext(params.get('next')));
    } catch (e) {
      // The API's own message is shown as-is (invalid_credentials, rate_limited, ...).
      setError(e instanceof ApiError ? e.message : 'Prijava nije uspela. Proverite vezu i pokušajte ponovo.');
      setPending(false);
    }
  }

  return (
    <main className="login-page">
      <LoginBackdrop />
      <div className="login-split">
        <div className="login-brand">
          <span className="brand">
            <span className="brand-mark" aria-hidden="true" />
            <span>Centralni admin</span>
          </span>
          <p className="login-headline">Licence za POS i hotelski sistem.</p>
          <p className="login-lead">Instalacije, rokovi i naplata na jednom mestu.</p>
          <p className="login-note">Nalog otvara vlasnik sistema.</p>
          <p className="login-note">
            Autor: <a href="https://ald1n.com" rel="noopener">Ald1n</a>
          </p>
        </div>
        <GlassCard className="login-card">
        <h1 className="mb-6">Prijava</h1>

        <form onSubmit={onSubmit} className="space-y-4" noValidate>
          <FormField label="E-pošta">
            {(p) => (
              <div className="login-field relative">
                <Mail className="login-input-icon" aria-hidden="true" />
                <input
                  {...p}
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="glass-input login-input"
                />
              </div>
            )}
          </FormField>
          <FormField label="Lozinka">
            {(p) => (
              <div className="login-field relative">
                <Lock className="login-input-icon" aria-hidden="true" />
                <input
                  {...p}
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="glass-input login-input"
                />
              </div>
            )}
          </FormField>
          <FormField label="Kod iz aplikacije" error={totpError} hint="Šest cifara iz aplikacije za autentifikaciju na telefonu.">
            {(p) => (
              <div className="login-field relative">
                <KeyRound className="login-input-icon" aria-hidden="true" />
                <input
                  {...p}
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  value={totp}
                  onChange={(e) => {
                    setTotp(e.target.value.replace(/\D/g, ''));
                    setTotpError(null);
                  }}
                  className="glass-input login-input"
                />
              </div>
            )}
          </FormField>

          {error && (
            <p role="alert" className="notice notice-danger">
              {error}
            </p>
          )}

          <button type="submit" disabled={pending} className="login-submit btn-glass-primary flex w-full items-center justify-center gap-2">
            {pending && <span className="btn-spinner" aria-hidden="true" />}
            {pending ? 'Prijavljivanje…' : 'Prijavi se'}
          </button>
        </form>
        </GlassCard>
      </div>
    </main>
  );
}

export default function LoginPage() {
  // useSearchParams needs a Suspense boundary or `next build` refuses to prerender the page.
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
