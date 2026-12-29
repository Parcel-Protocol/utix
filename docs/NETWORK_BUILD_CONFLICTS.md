# Network changes during builds (#593)

`buildForCurrentNetwork` captures both the selected Stellar network and its
provider epoch before building. It checks authorization and the snapshot before
calling the builder, then checks again after asynchronous work completes. A
change in either network or epoch returns a conflict and discards the generated
value. The caller must show the conflict and explicitly retry using a fresh
snapshot; retrying must rebuild from the original user inputs and must repeat
authorization. The helper never signs or submits.

## Recovery and edge cases

- A network change before build starts prevents any build work.
- A change during an asynchronous build invalidates its output, even if the
  user switches away and back, because the epoch also changes.
- Builder errors are returned as failures with no partial value. Preserve the
  inputs and let the user retry after resolving the underlying error.
- A denied or expired authorization returns `unauthorized`; callers should
  reconnect/re-authorize and start a fresh attempt.
- If a network switch occurs after the final check, downstream signing and
  submission must still perform their own wallet/network authorization check.

## Compatibility

This is an additive API. Existing network context fields and feature contracts
are unchanged. Consumers can adopt it incrementally around async transaction
construction; no stored data migration or rollback is required. To roll back,
remove a consumer wrapper and return to its prior builder flow; the helper has
no persistent state or side effects.
