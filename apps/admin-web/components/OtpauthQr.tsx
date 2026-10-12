'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/**
 * Shows a new operator's otpauth address as a QR code plus the address itself, exactly once.
 *
 * Same contract as OneTimeSecret: the address is copied into this component's own state on mount and wiped on
 * close, later prop changes are ignored (remount with a new `key` for another operator), and the caller must pass
 * the create RESULT straight in without ever writing it into a query or mutation cache. The address embeds the
 * TOTP secret, so the QR image is derived here and dropped with it; nothing is persisted or sent anywhere.
 */
export function OtpauthQr({ uri, onClose }: { uri: string; onClose: () => void }) {
  const [secret, setSecret] = useState<string | null>(uri);
  const [qr, setQr] = useState<string | null>(null);
  const [qrFailed, setQrFailed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (secret === null) return;
    let cancelled = false;
    QRCode.toDataURL(secret, { margin: 1, width: 224 }).then(
      (url) => {
        if (!cancelled) setQr(url);
      },
      () => {
        if (!cancelled) setQrFailed(true);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [secret]);

  if (secret === null) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret as string);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  function close() {
    setSecret(null);
    setQr(null);
    onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Podešavanje aplikacije za autentifikaciju"
        className="w-full max-w-lg space-y-4 rounded-lg bg-background p-6 shadow-lg"
      >
        <h2 className="text-lg font-semibold">Podešavanje aplikacije za autentifikaciju</h2>
        <p role="note" className="text-sm font-medium text-amber-600">
          Prikazuje se samo jednom. Operater mora ovo da skenira ili prepiše pre zatvaranja prozora.
        </p>
        <div className="flex justify-center">
          {qr ? (
            // A data URL, not a remote image: the secret never leaves the browser.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr} alt="QR kod" width={224} height={224} className="rounded-md bg-white" />
          ) : qrFailed ? (
            <p role="alert" className="text-sm text-red-600">
              QR kod nije napravljen. Operater može da prepiše adresu ispod.
            </p>
          ) : (
            <div role="status" className="py-12 text-sm text-gray-500">
              Pravljenje QR koda...
            </div>
          )}
        </div>
        <code className="block break-all rounded-md bg-muted px-3 py-2 text-sm">{secret}</code>
        <p className="text-sm text-muted-foreground">
          Adresa sadrži tajni ključ za drugi faktor. Operater je unosi u aplikaciju za autentifikaciju ako ne može da skenira kod.
        </p>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={copy} className="rounded-md border px-3 py-2 text-sm">
            {copied ? 'Kopirano' : 'Kopiraj'}
          </button>
          <button type="button" onClick={close} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground">
            Zatvori
          </button>
        </div>
      </div>
    </div>
  );
}

export default OtpauthQr;
