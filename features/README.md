# Admin audit receipts

Each admin change produces a signed receipt: who, what, when, and SHA-256 digests of the state before and after.

## Keys
`issue.ts` runs server-side only, with an Ed25519 key from a KMS or secret store.
`receipt.ts` needs only public keys. Keep retired public keys so old receipts still verify.

## Retry and recovery
- Retry with the same `changeId`. The change is applied at most once.
- `signing_failed` or `commit_failed`: nothing changed, so retry.
- `conflict`: the `changeId` was used for different content. Investigate; do not auto-retry.
- `Store.commit` must be atomic and `changeId` unique in storage.

## Rollback
Submit a new change with a new `changeId`, restoring the old state. Never edit or delete receipts.

## Limits
- A receipt does not show that no other receipt was deleted (no hash chain yet).
- Digests of guessable values can be brute-forced.
- A stolen signing key can forge receipts, including backdated ones.
- Authorization and the commit are separate steps, so a role revoked in between is not caught.

## Migration
Additive only. Existing contracts are unchanged; changes made before rollout have no receipt.
