'use client';

import { useState } from 'react';
import { z } from 'zod';
import { ApiKeyCreateDialog, type ApiKeyRequest } from '@/components/ApiKeyCreateDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { GlassCard } from '@/components/glass/GlassCard';
import { secretBoxClass } from '@/components/ModalShell';
import { OneTimeSecret } from '@/components/OneTimeSecret';
import { useMe } from '@/hooks/useMe';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { apiKeyListSchema, createdApiKeySchema, type ApiKey } from '@/lib/schemas';

const MCP_URL = 'https://mcp.ald1n.com/mcp';
const CLAUDE_CODE = `claude mcp add --transport http ald1n ${MCP_URL} --header "Authorization: Bearer <ključ>"`;

const STATUS: Record<ApiKey['status'], { label: string; tone: string }> = {
  active: { label: 'Aktivan', tone: 'good' },
  expired: { label: 'Istekao', tone: 'warn' },
  revoked: { label: 'Opozvan', tone: 'bad' },
};

/**
 * The operator's automation keys for the MCP server. Every call, the list included, needs a fresh TOTP code and a
 * code works once, so nothing here refetches on its own: the list lives in this component's state and is patched
 * after a create or a revoke. A new key's text is held only until its dialog is closed, never in a query cache.
 */
export default function McpKeysPage() {
  const { data: me } = useMe();
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [listing, setListing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<{ key: ApiKey; step: 'confirm' | 'totp' } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const owner = me?.roles.includes('owner') ?? false;

  async function list(totp: string) {
    const { items } = await api('GET', 'api-keys', { totp, schema: apiKeyListSchema });
    setKeys(items);
    setListing(false);
  }

  async function create(request: ApiKeyRequest, totp: string) {
    const { key, ...row } = await api('POST', 'api-keys', { body: request, totp, schema: createdApiKeySchema });
    setCreating(false);
    setSecret(key);
    setKeys((now) => now && [row, ...now]);
    setNotice(null);
  }

  async function revoke(totp: string) {
    const { id } = revoking!.key;
    try {
      await api('DELETE', `api-keys/${id}`, { totp, schema: z.undefined() });
    } catch (err) {
      // Only a wrong code is worth retrying in the code dialog; anything else is shown as the API worded it.
      if (err instanceof ApiError && err.code !== 'totp_required') {
        setNotice(err.message);
        setRevoking(null);
        return;
      }
      throw err;
    }
    const revokedAt = new Date().toISOString();
    setKeys((now) => now && now.map((k) => (k.id === id ? { ...k, status: 'revoked', revokedAt } : k)));
    setRevoking(null);
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-sr">MCP ključevi</h1>
        {owner && (
          <button type="button" onClick={() => setCreating(true)} className="btn-glass-primary">
            Novi ključ
          </button>
        )}
      </div>
      {me && !owner && (
        <p role="status" className="notice notice-warn">
          MCP ključeve pravi samo vlasnik.
        </p>
      )}
      {notice && (
        <p role="status" className="notice notice-warn">
          {notice}
        </p>
      )}
      {owner && (
        <GlassCard className="table-card">
          {keys === null ? (
            <div className="space-y-3 p-4">
              <p>Ključ pušta alat, na primer Claude, da radi u Centralnom Adminu u vaše ime.</p>
              <p className="text-sm text-soft">Lista ključeva se otvara kodom iz aplikacije.</p>
              <button type="button" onClick={() => setListing(true)} className="btn-glass">
                Prikaži ključeve
              </button>
            </div>
          ) : keys.length === 0 ? (
            <p className="p-4">Nema ključeva.</p>
          ) : (
            <div className="data-scroll">
              <table aria-label="MCP ključevi" className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Naziv</th>
                    <th scope="col">Prefiks</th>
                    <th scope="col">Opsezi</th>
                    <th scope="col">Rok</th>
                    <th scope="col">Poslednja upotreba</th>
                    <th scope="col">Status</th>
                    <th scope="col">
                      <span className="sr-only">Radnje</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.id}>
                      <td>{k.name}</td>
                      <td className="font-mono text-xs">{k.keyPrefix}</td>
                      <td>{k.scope.join(', ')}</td>
                      <td>{formatDateTime(k.expiresAt)}</td>
                      <td>{formatDateTime(k.lastUsedAt)}</td>
                      <td>
                        <span className="status-badge" data-tone={STATUS[k.status].tone}>
                          {STATUS[k.status].label}
                        </span>
                      </td>
                      <td>
                        {k.status === 'active' && (
                          <button
                            type="button"
                            aria-label={`Opozovi ključ ${k.name}`}
                            onClick={() => {
                              setNotice(null);
                              setRevoking({ key: k, step: 'confirm' });
                            }}
                            className="btn-glass-danger"
                          >
                            Opozovi
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </GlassCard>
      )}

      <FreshTotpDialog open={listing} title="Lista ključeva" onCancel={() => setListing(false)} onConfirm={list} />
      {creating && <ApiKeyCreateDialog onCreate={create} onCancel={() => setCreating(false)} />}
      {secret && (
        <OneTimeSecret
          value={secret}
          label="Novi MCP ključ je napravljen"
          warning="Prikazuje se samo jednom. Sačuvajte ga pre zatvaranja prozora."
          onClose={() => setSecret(null)}
          note={
            <div className="space-y-2">
              <p>
                Adresa servera: <code>{MCP_URL}</code>, zaglavlje <code>Authorization: Bearer &lt;ključ&gt;</code>.
              </p>
              <p>Claude Code, jedna komanda u terminalu:</p>
              <code className={secretBoxClass}>{CLAUDE_CODE}</code>
              <p>
                claude.ai: Settings → Connectors → Add custom connector. Upišite adresu servera, pa u „Request headers“ dodajte{' '}
                <code>authorization</code> sa vrednošću <code>Bearer &lt;ključ&gt;</code>. Ako dijalog sam dodaje „Bearer“, upišite samo
                ključ. Ako tog polja nema, koristite Claude Code.
              </p>
            </div>
          }
        />
      )}
      <ConfirmDialog
        open={revoking?.step === 'confirm'}
        title="Opoziv ključa"
        confirmLabel="Nastavi"
        message={`Ključ „${revoking?.key.name}“ prestaje da važi odmah. Alat koji ga koristi više neće imati pristup.`}
        onConfirm={() => setRevoking((now) => now && { ...now, step: 'totp' })}
        onCancel={() => setRevoking(null)}
      />
      <FreshTotpDialog
        open={revoking?.step === 'totp'}
        title="Potvrda opoziva"
        onCancel={() => setRevoking(null)}
        onConfirm={revoke}
      />
    </div>
  );
}
