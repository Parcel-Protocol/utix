import { sha256Hex } from "@/core/ledger/sha256";
import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { err, ok, type Result } from "@/core/result/result";

export type ImportedRecordProvenanceError =
  | "provenance_source_required"
  | "provenance_record_invalid"
  | "provenance_signature_invalid"
  | "provenance_signing_failed"
  | "provenance_permission_denied";

export interface ImportProvenanceSigner {
  readonly signerId: string;
  sign(payload: string): string;
}

export interface ImportProvenanceVerifier {
  verify(payload: string, signature: string): boolean;
}

export interface ImportedRecordProvenance {
  /** "1.0" signatures cover only source and digest; "1.1" cover every field. */
  readonly schemaVersion: "1.0" | "1.1";
  readonly source: string;
  readonly importedAt: string;
  readonly recordDigest: string;
  readonly algorithm: "SHA-256";
  readonly signature?: {
    readonly signerId: string;
    readonly value: string;
  };
}

export interface ProvenanceEnvelope<T> {
  readonly record: T;
  readonly provenance: ImportedRecordProvenance;
}

/**
 * Deterministic JSON. A value JSON cannot represent faithfully throws, because
 * hashing a stand-in would give different records the same digest.
 */
function canonical(value: unknown): string {
  if (value !== null && typeof value === "object") {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return canonical(toJSON.call(value));
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
    }
    if (Object.prototype.toString.call(value) !== "[object Object]") {
      throw new TypeError("Unsupported value in imported record");
    }
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("Non-finite number in imported record");
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Unsupported value in imported record");
  return encoded;
}

export function canonicalImportedRecord(record: unknown): string {
  return canonical(record);
}

export function createImportedRecordProvenance(
  record: unknown,
  source: string,
  options: {
    readonly importedAt?: string;
    readonly signer?: ImportProvenanceSigner;
  } = {}
): Result<ImportedRecordProvenance, ImportedRecordProvenanceError> {
  if (!source.trim()) return err("provenance_source_required");
  if (record === null || record === undefined || typeof record === "function") {
    return err("provenance_record_invalid");
  }

  let canonicalRecord: string;
  try {
    canonicalRecord = canonicalImportedRecord(record);
  } catch {
    return err("provenance_record_invalid");
  }

  const unsigned = {
    schemaVersion: "1.1",
    source: source.trim(),
    importedAt: options.importedAt ?? new Date().toISOString(),
    recordDigest: sha256Hex(canonicalRecord),
    algorithm: "SHA-256"
  } as const;
  if (!options.signer) return ok(unsigned);

  const { signerId } = options.signer;
  try {
    const value = options.signer.sign(signaturePayload(unsigned, signerId));
    return ok({ ...unsigned, signature: { signerId, value } });
  } catch {
    // Nothing is returned half-signed; the caller can retry the import.
    return err("provenance_signing_failed");
  }
}

function signaturePayload(
  provenance: Omit<ImportedRecordProvenance, "signature">,
  signerId: string
): string {
  const { schemaVersion, source, importedAt, recordDigest, algorithm } = provenance;
  if (schemaVersion === "1.0") return `${source}:${recordDigest}`;
  return canonical({ schemaVersion, source, importedAt, recordDigest, algorithm, signerId });
}

/**
 * Passing a `verifier` means a signature is expected: an envelope without one
 * is refused, so stripping the signature does not downgrade to a digest check.
 */
export function verifyImportedRecordProvenance(
  record: unknown,
  provenance: ImportedRecordProvenance,
  verifier?: ImportProvenanceVerifier
): Result<boolean, ImportedRecordProvenanceError> {
  if (provenance.algorithm !== "SHA-256" || provenance.recordDigest.length !== 64) {
    return err("provenance_signature_invalid");
  }
  let expected: string;
  try {
    expected = sha256Hex(canonicalImportedRecord(record));
  } catch {
    return err("provenance_record_invalid");
  }
  if (provenance.recordDigest !== expected) return ok(false);
  if (!provenance.signature) {
    return verifier ? err("provenance_signature_invalid") : ok(true);
  }
  if (!verifier) return err("provenance_signature_invalid");
  const payload = signaturePayload(provenance, provenance.signature.signerId);
  return ok(verifier.verify(payload, provenance.signature.value));
}

export function executeImportedRecordImport<T>(
  record: T,
  source: string,
  auth: AuthContext,
  signer?: ImportProvenanceSigner
): Result<ProvenanceEnvelope<T>, ImportedRecordProvenanceError> {
  if (!hasPermission(auth.role, "admin:recovery")) {
    return err("provenance_permission_denied");
  }
  const provenance = createImportedRecordProvenance(record, source, { signer });
  if (!provenance.ok) return provenance;
  return ok({ record, provenance: provenance.value });
}
