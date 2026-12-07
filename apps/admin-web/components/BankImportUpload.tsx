'use client';

import { useId, useRef, useState, type ChangeEvent } from 'react';
import { MAX_IMPORT_BYTES, useUploadBankImport } from '@/hooks/useBankImports';
import { inputClass, primaryButtonClass } from '@/components/ModalShell';
import type { BankImport } from '@/lib/schemas';

/** Picks a CSV bank statement, reads it in the browser and posts its text. The server validates the content. */
export function BankImportUpload({ onUploaded }: { onUploaded?: (imported: BankImport) => void }) {
  const inputId = useId();
  const upload = useUploadBankImport();
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BankImport | null>(null);
  // Ref guard: a double click submits twice before the disabled state renders.
  const inFlight = useRef(false);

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
      const imported = await upload.mutateAsync({ filename: file.name, content: await file.text() });
      setResult(imported);
      setFile(null);
      onUploaded?.(imported);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Izvod nije uvezen.');
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <div className="space-y-2">
      <label htmlFor={inputId} className="block text-sm font-medium">
        CSV izvod
      </label>
      <div className="toolbar">
        <input id={inputId} type="file" accept=".csv,text/csv" onChange={choose} className={inputClass} />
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
