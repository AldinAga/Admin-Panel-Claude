'use client';

import { useId, useRef, useState, type ChangeEvent } from 'react';
import { MAX_IMPORT_BYTES, useUploadBankImport } from '@/hooks/useBankImports';
import { inputClass, primaryButtonClass } from '@/components/ModalShell';
import type { BankImport } from '@/lib/schemas';

// Chunked: spreading a 512 KiB array into String.fromCharCode in one call overflows the argument limit.
function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Picks a CSV bank statement, reads its bytes in the browser and posts them base64-encoded. The server decodes and validates. */
export function BankImportUpload({ onUploaded }: { onUploaded?: (imported: BankImport) => void }) {
  const inputId = useId();
  const upload = useUploadBankImport();
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BankImport | null>(null);
  // Ref guard: a double click submits twice before the disabled state renders.
  const inFlight = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  function choose(event: ChangeEvent<HTMLInputElement>) {
    const picked = event.target.files?.[0] ?? null;
    setResult(null);
    if (picked && picked.size > MAX_IMPORT_BYTES) {
      setFile(null);
      setError('Fajl je veći od 512 KiB.');
      return;
    }
    setError(null);
    setFile(picked);
  }

  async function submit() {
    if (!file || inFlight.current) return;
    inFlight.current = true;
    setError(null);
    try {
      // Raw bytes, not file.text(): the server decodes UTF-8 or Windows-1250, the browser would turn the latter into U+FFFD.
      const imported = await upload.mutateAsync({ filename: file.name, contentBase64: toBase64(await file.arrayBuffer()) });
      setResult(imported);
      setFile(null);
      onUploaded?.(imported);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Izvod nije uvezen.');
    } finally {
      inFlight.current = false;
      // The browser fires no change event for the same file twice; clearing lets the operator re-pick it after a failure.
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  return (
    <div className="space-y-2">
      <label htmlFor={inputId} className="block text-sm font-medium">
        CSV izvod
      </label>
      <div className="toolbar">
        <input ref={inputRef} id={inputId} type="file" accept=".csv,text/csv" onChange={choose} className={inputClass} />
        <button type="button" onClick={() => void submit()} disabled={!file || upload.isPending} className={primaryButtonClass}>
          Uvezi izvod
        </button>
      </div>
      {file && <p className="text-sm">{file.name}</p>}
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      {result && (
        <p role="status" className="text-sm">
          Uvezeno stavki: {result.lineCount} (uplata {result.creditCount}, preskočenih zaduženja {result.skippedDebits}, duplikata {result.duplicates}).
        </p>
      )}
    </div>
  );
}

export default BankImportUpload;
