'use client';

import { Suspense, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { KeyRound, Lock, Mail, ShieldCheck } from 'lucide-react';
import { z } from 'zod';
import { apiRequest, ApiError } from '@/lib/api';
import { safeNext } from '@/lib/safe-next';
import { FormField } from '@/components/FormField';
import { GlassBackdrop } from '@/components/glass/GlassBackdrop';
import { GlassCard } from '@/components/glass/GlassCard';
import { ThemeModeSwitch } from '@/components/ThemeModeSwitch';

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
    <main className="relative flex min-h-screen items-center justify-center p-4">
      <GlassBackdrop />
      <div className="absolute right-4 top-4 z-10">
        <ThemeModeSwitch />
      </div>
      <GlassCard className="login-card relative z-10 w-full max-w-md">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <div className="login-logo-glow">
            <ShieldCheck className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-semibold">Centralni admin</h1>
          <p className="text-soft text-sm">Prijavite se da biste upravljali licencama.</p>
        </div>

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
          <FormField label="Kod iz aplikacije" error={totpError} hint="Šestocifreni kod iz aplikacije za autentifikaciju.">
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
            <p role="alert" className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-800 dark:text-red-200">
              {error}
            </p>
          )}

          <button type="submit" disabled={pending} className="login-submit btn-glass-primary flex w-full items-center justify-center gap-2">
            {pending && <span className="btn-spinner" aria-hidden="true" />}
            {pending ? 'Prijavljivanje…' : 'Prijavi se'}
          </button>
        </form>
      </GlassCard>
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
