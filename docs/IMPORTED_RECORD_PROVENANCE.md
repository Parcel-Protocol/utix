# Imported record provenance

Imported records can carry a schema-versioned provenance envelope from
`core/provenance/imported-record.ts`. The envelope records the source, import
time, SHA-256 digest of a canonical JSON representation, and an optional
signer ID/signature.

## Paths

- **Normal:** a maintainer or administrative actor imports a record and receives
  the original record plus a provenance envelope.
- **Failure:** missing source names and invalid records return stable
  provenance error codes before mutation.
- **Retry:** canonicalization sorts object keys, so repeated imports of the
  same record produce the same digest and no duplicate cryptographic state.
- **Authorization:** viewers are denied with `provenance_permission_denied`;
  only actors with `admin:recovery` may execute imports.
- **Tampering:** verification recomputes the canonical digest and rejects
  changed record data.

## What a signature covers

Envelopes are written as schema `1.1`, whose signature covers the schema
version, source, import time, digest, algorithm and signer ID. Supplying a
verifier requires a signature, so an envelope with its signature removed is
refused. If the signer throws, the import returns `provenance_signing_failed`
and can be retried.

Records are hashed as JSON. Values with `toJSON` (such as `Date`) use it;
non-finite numbers, `Map`, `Set`, functions and other values JSON would flatten
are rejected with `provenance_record_invalid`.

## Migration from 1.0

Stored `1.0` envelopes still verify with their original `source:digest`
signature payload; their `importedAt` and `signerId` are not protected, so
re-sign them if that matters. One exception: a `1.0` envelope for a record that
holds a `Date`, `Map`, `Set` or non-finite number no longer verifies, because
its digest never covered that value. Re-import such records. Verifiers must
accept the new signature payload for `1.1`.

## Rollback

Provenance is additive. If signature verification is not available, digest
verification remains useful as an integrity check. Removing provenance reads
and envelope fields does not require a storage migration. To roll back a
signed import, remove the envelope for the imported record and restore the
previous record version from the normal backup/recovery mechanism.
