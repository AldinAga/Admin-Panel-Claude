'use client';

import { useEffect, useRef, useState } from 'react';
import { copyText, selectElementText } from '@/lib/clipboard';
import { ModalShell, primaryButtonClass, secondaryButtonClass, secretBoxClass } from '@/components/ModalShell';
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
  const [copyFailed, setCopyFailed] = useState(false);
  const box = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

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
    const ok = await copyText(secret as string);
    setCopied(ok);
    setCopyFailed(!ok);
    clearTimeout(timer.current);
    if (ok) {
      timer.current = setTimeout(() => setCopied(false), 1500);
    } else {
      // Leave the text selected so Ctrl+C finishes the job.
      selectElementText(box.current);
    }
  }

  function close() {
    setSecret(null);
    setQr(null);
    onClose();
  }

  return (
    <ModalShell label="Podešavanje aplikacije za autentifikaciju">
      <h2 className="text-lg font-semibold">Podešavanje aplikacije za autentifikaciju</h2>
      <p role="note" className="text-sm font-medium text-amber-600 dark:text-amber-400">
        Prikazuje se samo jednom. Operater mora ovo da skenira ili prepiše pre zatvaranja prozora.
      </p>
      <div className="flex justify-center">
        {qr ? (
          // A data URL, not a remote image: the secret never leaves the browser.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={qr} alt="QR kod" width={224} height={224} className="rounded-md bg-white" />
        ) : qrFailed ? (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            QR kod nije napravljen. Operater može da prepiše adresu ispod.
          </p>
        ) : (
          <div role="status" className="py-12 text-sm text-gray-500">
            Pravljenje QR koda...
          </div>
        )}
      </div>
      <code ref={box} className={secretBoxClass}>
        {secret}
      </code>
      {copyFailed && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          Kopiranje nije uspelo — označite tekst i kopirajte ručno (Ctrl+C)
        </p>
      )}
      <p className="text-sm text-gray-600 dark:text-gray-400">
        Adresa sadrži tajni ključ za drugi faktor. Operater je unosi u aplikaciju za autentifikaciju ako ne može da skenira kod.
      </p>
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" onClick={copy} className={secondaryButtonClass}>
          {copied ? 'Kopirano' : 'Kopiraj'}
        </button>
        <button type="button" onClick={close} className={primaryButtonClass}>
          Zatvori
        </button>
      </div>
    </ModalShell>
  );
}

export default OtpauthQr;
