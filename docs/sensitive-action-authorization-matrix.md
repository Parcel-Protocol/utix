# Sensitive action authorization matrix

This note documents the authorization matrix covered by `core/auth/__tests__/sensitive-action-authorization-matrix.test.ts` for protected maintainer actions.

## Matrix

| Case | Condition | Expected outcome |
| --- | --- | --- |
| Normal | Approved intent, matching action/target/parameters, executor authorized | Action executes and receipt is recorded |
| Authorization failure | Executor not in `authorizedMaintainers` allowlist | Rejected with `unauthorized_actor`; intent remains approved |
| Authorization failure | `requireSignerAsExecutor` enabled and executor did not sign/request | Rejected with `unauthorized_actor`; intent remains approved |
| Validation failure | Action/target/parameter mismatch | Rejected (`action_mismatch` / `target_mismatch` / `parameter_mismatch`) |
| State failure | Intent not approved yet | Rejected with `approval_not_ready` |
| Expiry failure | Intent expired before execution | Rejected with `approval_expired` |
| Retry/replay | Same approved intent executed again after success | Rejected with `already_executed`; side effect runs once |

## Edge cases

- Approval signatures are still required before protected execution (`approval_not_ready` until threshold is met).
- Parameter verification is strict for provided keys; mismatched values are denied.
- Expired intents are denied even if previously signed.
- Replay protection is keyed by the approval intent/receipt; retries must not re-run the side effect.

## Recovery / rollback

- **Unauthorized actor / signer mismatch:** use an executor public key that is allowlisted (and a signer when required), then retry with the same approved intent.
- **Action/target/parameter mismatch:** do not reuse an approval for a different operation; propose a new intent with the correct payload.
- **Not approved:** collect the remaining required maintainer signatures, then retry.
- **Expired:** create a new intent (new nonce/hash/expiry), collect signatures again, and execute the new intent.
- **Already executed (replay):** treat as terminal success/failure based on the existing receipt; do not create a second side effect. If a new run is required, create a new approval intent.
