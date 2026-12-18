/** Server-side issuing. Never call this with a key held in the browser. */
import { AdminChange, Receipt, ReceiptBody, payloadOf, sha256 } from './receipt';

export interface Signer {
  keyId: string;
  sign(payload: string): Promise<string>;
}

export interface Store {
  find(changeId: string): Promise<Receipt | undefined>;
  /**
   * In ONE transaction: if changeId exists, return the stored receipt and do
   * nothing. Otherwise check state still equals change.before, apply the change,
   * save the receipt and return it. Throw on any failure, leaving no trace.
   */
  commit(change: AdminChange, receipt: Receipt): Promise<Receipt>;
}

export type ErrorCode = 'forbidden' | 'conflict' | 'signing_failed' | 'commit_failed';

export class ReceiptError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}

export interface Deps {
  signer: Signer;
  store: Store;
  /** The actor must come from the authenticated session, not the request body. */
  authorize(actor: string, action: string, target: string): Promise<boolean>;
  now?: () => Date;
}

async function bodyFor(change: AdminChange, keyId: string, issuedAt: string): Promise<ReceiptBody> {
  const { changeId, actor, action, target, before, after } = change;
  const [beforeHash, afterHash] = await Promise.all([sha256(before), sha256(after)]);
  return { version: 1, keyId, issuedAt, changeId, actor, action, target, beforeHash, afterHash };
}

/** A retry must describe the same change; key and time may differ. */
async function assertSameChange(change: AdminChange, existing: Receipt): Promise<Receipt> {
  const expected = await bodyFor(change, existing.keyId, existing.issuedAt);
  if (payloadOf(expected) !== payloadOf(existing)) throw new ReceiptError('conflict');
  return existing;
}

export async function applyAdminChange(change: AdminChange, deps: Deps): Promise<Receipt> {
  // Checked on retries too, so revoked admins cannot fetch old receipts.
  if (!(await deps.authorize(change.actor, change.action, change.target))) {
    throw new ReceiptError('forbidden');
  }

  const existing = await deps.store.find(change.changeId);
  if (existing) return assertSameChange(change, existing);

  const issuedAt = (deps.now?.() ?? new Date()).toISOString();
  const body = await bodyFor(change, deps.signer.keyId, issuedAt);
  let receipt: Receipt;
  try {
    receipt = { ...body, signature: await deps.signer.sign(payloadOf(body)) };
  } catch {
    throw new ReceiptError('signing_failed');
  }

  let stored: Receipt;
  try {
    stored = await deps.store.commit(change, receipt);
  } catch {
    throw new ReceiptError('commit_failed');
  }
  return assertSameChange(change, stored);
}
