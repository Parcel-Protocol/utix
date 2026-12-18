import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applyAdminChange, Deps, Store } from './issue';
import { AdminChange, Receipt, Verify, verifyReceipt } from './receipt';

const keys = generateKeyPairSync('ed25519');
const check: Verify = async (keyId, payload, signature) =>
  keyId === 'k1' && verify(null, Buffer.from(payload), keys.publicKey, Buffer.from(signature, 'base64'));

const change: AdminChange = {
  changeId: 'c1', actor: 'alice', action: 'fee.update', target: 'event:1', before: '1', after: '2',
};

function setup() {
  const saved = new Map<string, Receipt>();
  const flags = { signFails: false, commitFails: false, applied: 0 };
  const store: Store = {
    find: async (id) => saved.get(id),
    commit: async (c, receipt) => {
      const old = saved.get(c.changeId);
      if (old) return old;
      if (flags.commitFails) throw new Error('db down');
      flags.applied++;
      saved.set(c.changeId, receipt);
      return receipt;
    },
  };
  const deps: Deps = {
    store,
    authorize: async (actor) => actor === 'alice',
    signer: {
      keyId: 'k1',
      sign: async (payload) => {
        if (flags.signFails) throw new Error('kms down');
        return sign(null, Buffer.from(payload), keys.privateKey).toString('base64');
      },
    },
  };
  return { deps, flags, saved };
}

const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.code);

describe('admin audit receipts', () => {
  it('issues a verifiable receipt without raw state', async () => {
    const { deps } = setup();
    const receipt = await applyAdminChange({ ...change, before: 'private-old' }, deps);
    expect(await verifyReceipt(receipt, check)).toBe(true);
    expect(JSON.stringify(receipt).includes('private-old')).toBe(false);
  });

  it('rejects tampering and unknown keys', async () => {
    const { deps } = setup();
    const receipt = await applyAdminChange(change, deps);
    expect(await verifyReceipt({ ...receipt, actor: 'mallory' }, check)).toBe(false);
    expect(await verifyReceipt({ ...receipt, keyId: 'k2' }, check)).toBe(false);
  });

  it('applies once across retries', async () => {
    const { deps, flags } = setup();
    const first = await applyAdminChange(change, deps);
    const second = await applyAdminChange(change, deps);
    expect(second.signature).toBe(first.signature);
    expect(flags.applied).toBe(1);
  });

  it('rejects a reused changeId with different content', async () => {
    const { deps } = setup();
    await applyAdminChange(change, deps);
    expect(await codeOf(applyAdminChange({ ...change, after: '3' }, deps))).toBe('conflict');
  });

  it('refuses unauthorized actors', async () => {
    const { deps, flags } = setup();
    expect(await codeOf(applyAdminChange({ ...change, actor: 'bob' }, deps))).toBe('forbidden');
    expect(flags.applied).toBe(0);
  });

  it('changes nothing when signing fails, then recovers', async () => {
    const { deps, flags, saved } = setup();
    flags.signFails = true;
    expect(await codeOf(applyAdminChange(change, deps))).toBe('signing_failed');
    expect(saved.size).toBe(0);
    flags.signFails = false;
    expect(await codeOf(applyAdminChange(change, deps))).toBe('ok');
  });

  it('changes nothing when commit fails, then recovers', async () => {
    const { deps, flags } = setup();
    flags.commitFails = true;
    expect(await codeOf(applyAdminChange(change, deps))).toBe('commit_failed');
    expect(flags.applied).toBe(0);
    flags.commitFails = false;
    expect(await codeOf(applyAdminChange(change, deps))).toBe('ok');
  });
});
