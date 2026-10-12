'use client';

import { api } from '@/lib/api';
import { ownerInviteIssuedSchema, type OwnerInviteIssued } from '@/lib/schemas';

/**
 * A plain async function, not useMutation: a mutation keeps its result in the mutation cache and the result
 * carries the plaintext invite code, which must live only in the dialog that shows it. The caller passes the
 * returned value straight to OneTimeSecret; nothing here stores it, and nothing is invalidated because issuing an
 * invite changes nothing any list displays.
 */
export function issueOwnerInvite(subscriptionId: string, email: string, totp: string): Promise<OwnerInviteIssued> {
  return api('POST', `subscriptions/${encodeURIComponent(subscriptionId)}/owner-invite`, {
    body: { email },
    totp,
    schema: ownerInviteIssuedSchema,
  });
}
