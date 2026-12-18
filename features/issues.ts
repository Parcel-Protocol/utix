/** Pure receipt format and verification. Holds no keys, safe to ship to a browser. */
export interface AdminChange {
  changeId: string; // idempotency key, reuse it when retrying
  actor: string;
  action: string;
  target: string;
  before: string; // serialized state; only its digest is kept
  after: string;
}

export interface ReceiptBody {
  version: 1;
  keyId: string;
  issuedAt: string;
  changeId: string;
  actor: string;
  action: string;
  target: string;
  beforeHash: string;
  afterHash: string;
}

export interface Receipt extends ReceiptBody {
  signature: string;
}

export type Verify = (keyId: string, payload: string, signature: string) => Promise<boolean>;

export async function sha256(text: string): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Fixed field order, so signer and verifier always see the same bytes. */
export function payloadOf(r: ReceiptBody): string {
  return JSON.stringify([
    'utix.admin-receipt', r.version, r.keyId, r.issuedAt, r.changeId,
    r.actor, r.action, r.target, r.beforeHash, r.afterHash,
  ]);
}

export async function verifyReceipt(receipt: Receipt, verify: Verify): Promise<boolean> {
  if (receipt.version !== 1) return false;
  try {
    return await verify(receipt.keyId, payloadOf(receipt), receipt.signature);
  } catch {
    return false; // unknown key or malformed signature
  }
}
