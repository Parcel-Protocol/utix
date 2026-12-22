import { describe, expect, it } from "vitest";
import { sha256Hex } from "@/core/ledger/sha256";
import {
  createImportedRecordProvenance,
  executeImportedRecordImport,
  verifyImportedRecordProvenance,
  type ImportedRecordProvenance
} from "../imported-record";

const signer = { signerId: "key-1", sign: (payload: string) => `signed:${payload}` };
const verifier = { verify: (payload: string, signature: string) => signature === `signed:${payload}` };

function signed() {
  const result = createImportedRecordProvenance({ id: "one" }, "fixture", { signer });
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

const verify = (provenance: ImportedRecordProvenance) =>
  verifyImportedRecordProvenance({ id: "one" }, provenance, verifier);

describe("imported record signatures", () => {
  it("verifies an untouched envelope", () => {
    expect(verify(signed()).value).toBe(true);
  });

  it("detects changes to signed metadata", () => {
    const original = signed();
    expect(verify({ ...original, importedAt: "2000-01-01T00:00:00.000Z" }).value).toBe(false);
    expect(verify({ ...original, source: "other" }).value).toBe(false);
    expect(verify({ ...original, schemaVersion: "1.0" }).value).toBe(false);
    expect(verify({ ...original, signature: { ...original.signature!, signerId: "key-2" } }).value).toBe(false);
  });

  it("rejects a valid signed envelope replayed against a different record (#537)", () => {
    const envelope = signed();
    const forged = verifyImportedRecordProvenance({ id: "two" }, envelope, verifier);
    expect(forged.ok).toBe(true);
    if (forged.ok) expect(forged.value).toBe(false);
  });

  it("refuses an envelope whose signature was stripped", () => {
    const { signature: _removed, ...stripped } = signed();
    expect(verify(stripped).code).toBe("provenance_signature_invalid");
  });

  it("still verifies a stored 1.0 envelope", () => {
    const digest = sha256Hex('{"id":"one"}');
    expect(
      verify({
        schemaVersion: "1.0",
        source: "fixture",
        importedAt: "2026-01-01T00:00:00.000Z",
        recordDigest: digest,
        algorithm: "SHA-256",
        signature: { signerId: "key-1", value: `signed:fixture:${digest}` }
      }).value
    ).toBe(true);
  });

  it("gives different dates different digests and rejects unhashable values", () => {
    const digest = (record: unknown) => createImportedRecordProvenance(record, "fixture").value?.recordDigest;
    expect(digest({ at: new Date(0) })).not.toBe(digest({ at: new Date(1) }));
    for (const value of [Number.NaN, new Map(), new Set(), () => 1, 1n]) {
      expect(createImportedRecordProvenance({ value }, "fixture").code).toBe("provenance_record_invalid");
    }
  });

  it("reports a signer outage and succeeds on retry", () => {
    let calls = 0;
    const flaky = {
      signerId: "key-1",
      sign: (payload: string) => {
        calls += 1;
        if (calls === 1) throw new Error("kms unavailable");
        return `signed:${payload}`;
      }
    };
    const auth = { role: "maintainer" as const };

    expect(executeImportedRecordImport({ id: "one" }, "fixture", auth, flaky).code).toBe("provenance_signing_failed");
    expect(executeImportedRecordImport({ id: "one" }, "fixture", auth, flaky).ok).toBe(true);
  });

  it("does not call the signer for a viewer", () => {
    let calls = 0;
    const counting = { signerId: "key-1", sign: () => String((calls += 1)) };
    const result = executeImportedRecordImport({ id: "one" }, "fixture", { role: "viewer" }, counting);

    expect(result.code).toBe("provenance_permission_denied");
    expect(calls).toBe(0);
  });
});
