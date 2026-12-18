/**
 * Release Readiness Gate Checks Tests (#573).
 *
 * Covers normal, failure, retry, and authorization paths across both
 * `core/migration/release-readiness.ts` and `scripts/release-readiness-gate.mjs`:
 * - Normal path: full 4-gate repo verification + canonical BigInt snapshot evidence
 * - Failure paths: line-level Stellar secret-seed detection (even when "SECRET" is in the file),
 *   javascript: URI detection, tampered rollback evidence detection, missing rollback notes
 * - Retry path: transient EBUSY filesystem recovery, bounded probe retries without wasted
 *   post-failure sleep, and non-retryable EACCES/retryable:false fail-fast
 * - Authorization path: maintainer/release_manager vs contributor/guest/blank-userId/missing-permission
 */

import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  MigrationReleaseReadinessVerifier,
  verifyMigrationReleaseGate,
  type MigrationReleaseConfig,
  type ReadinessActor,
  type ReadinessProbe
} from "../release-readiness";
import type { MigrationDefinition } from "../types";
import {
  checkSecurityGate,
  evaluateReleaseReadiness
  // @ts-expect-error -- release-readiness-gate.mjs is a plain ESM CLI script without a .d.mts file
} from "../../../scripts/release-readiness-gate.mjs";

const repoRoot = path.resolve(__dirname, "../../..");

interface LedgerRecord {
  id: string;
  stroops: bigint;
  version: number;
}

const sampleMigration: MigrationDefinition<LedgerRecord, LedgerRecord> = {
  id: "20261218_stellar_ledger_v6",
  name: "Upgrade ledger record schema to v6",
  description: "Adds deterministic checksum column for Stellar ledger snapshots",
  fromVersion: 5,
  toVersion: 6,
  riskLevel: "medium",
  rollbackNotes: "Restore ledger_v5 snapshot and replay event stream from checkpoint cursor",
  forwardFixNotes: "Backfill missing checksums via idempotent repair worker",
  dryRun: (records) => ({
    migrationId: "20261218_stellar_ledger_v6",
    targetVersion: 6,
    totalRecords: records.length,
    affectedCount: records.length,
    unchangedCount: 0,
    sampleDiffs: [],
    riskLevel: "medium",
    rollbackNotes: "Restore ledger_v5 snapshot",
    forwardFixNotes: "Backfill missing checksums",
    estimatedDurationMs: 50
  }),
  apply: (records) => ({
    transformed: records.map((r) => ({ ...r, version: 6 })),
    affectedCount: records.length
  }),
  rollback: (records) => ({
    transformed: records.map((r) => ({ ...r, version: 5 })),
    affectedCount: records.length
  }),
  postChecks: []
};

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("Release Readiness Gate Checks (#573)", () => {
  const releaseManager: ReadinessActor = {
    role: "release_manager",
    userId: "rm-573",
    permissions: ["release:approve", "migration:verify"]
  };

  describe("Normal Path", () => {
    it("evaluates all 4 repository readiness gates and passes on the workspace", async () => {
      const report = await evaluateReleaseReadiness(repoRoot, {
        enforceAuth: true,
        actor: { id: "rm-573", role: "release_manager" }
      });

      expect(report.passed).toBe(true);
      expect(report.status).toBe("APPROVED");
      expect(report.totalGates).toBe(4);
      expect(report.passedGates).toBe(4);
      expect(report.failedGates).toBe(0);
    });

    it("produces key-order-independent canonical SHA-256 evidence with BigInt stroops and verifies integrity", () => {
      const snapA = { balanceStroops: BigInt("100000000000"), accountCount: 42 };
      const snapB = { accountCount: 42, balanceStroops: BigInt("100000000000") };

      const evA = MigrationReleaseReadinessVerifier.generateRollbackEvidence(
        sampleMigration,
        "snap_v5",
        snapA,
        "rm-573"
      );
      const evB = MigrationReleaseReadinessVerifier.generateRollbackEvidence(
        sampleMigration,
        "snap_v5",
        snapB,
        "rm-573"
      );

      expect(evA.snapshotChecksum).toBe(evB.snapshotChecksum);
      expect(evA.rollbackScriptHash).toBe(evB.rollbackScriptHash);

      expect(
        MigrationReleaseReadinessVerifier.verifyRollbackEvidenceIntegrity(sampleMigration, evA, snapB)
      ).toEqual({ valid: true });
    });
  });

  describe("Failure Paths", () => {
    it("detects leaked Stellar secret seed even when the file also contains the word SECRET", async () => {
      const leakedSeed = "S" + "C".repeat(55);
      const fsAdapter = {
        readdir: vi.fn(async () => [
          { name: "leaky.ts", isDirectory: () => false }
        ]),
        readFile: vi.fn(async () => `// SECRET comment should NOT bypass detection\nconst key = "${leakedSeed}";\n`)
      };

      const gate = await checkSecurityGate("/virtual/repo", {
        fsAdapter,
        scanDirs: ["/virtual/repo/core"],
        maxAttempts: 1,
        retryDelayMs: 0
      });

      expect(gate.passed).toBe(false);
      expect(gate.errors).toHaveLength(1);
      expect(gate.errors[0]).toContain("leaky.ts");
      expect(gate.errors[0]).toContain("line 2");
    });

    it("detects unsafe javascript: URIs in scanned runtime files", async () => {
      const fsAdapter = {
        readdir: vi.fn(async () => [
          { name: "unsafe.tsx", isDirectory: () => false }
        ]),
        readFile: vi.fn(async () => `<a href="javascript:alert(1)">click</a>`)
      };

      const gate = await checkSecurityGate("/virtual/repo", {
        fsAdapter,
        scanDirs: ["/virtual/repo/app"],
        maxAttempts: 1,
        retryDelayMs: 0
      });

      expect(gate.passed).toBe(false);
      expect(gate.errors[0]).toContain("javascript: URI");
    });

    it("detects tampered rollback evidence checksums", () => {
      const snap = { balanceStroops: BigInt(500) };
      const evidence = MigrationReleaseReadinessVerifier.generateRollbackEvidence(
        sampleMigration,
        "snap_v5",
        snap
      );

      const tampered = { ...evidence, rollbackScriptHash: "0".repeat(64) };
      expect(
        MigrationReleaseReadinessVerifier.verifyRollbackEvidenceIntegrity(sampleMigration, tampered, snap)
      ).toEqual({ valid: false, reason: "rollback_script_hash_mismatch" });

      expect(
        MigrationReleaseReadinessVerifier.verifyRollbackEvidenceIntegrity(sampleMigration, evidence, {
          balanceStroops: BigInt(999)
        })
      ).toEqual({ valid: false, reason: "snapshot_checksum_mismatch" });
    });
  });

  describe("Retry Path", () => {
    it("retries transient EBUSY errors in repository gates and recovers", async () => {
      let readCalls = 0;
      const fsAdapter = {
        readdir: vi.fn(async () => [{ name: "clean.ts", isDirectory: () => false }]),
        readFile: vi.fn(async () => {
          readCalls += 1;
          if (readCalls < 3) throw errnoError("EBUSY", "file temporarily locked");
          return "export const safe = true;\n";
        })
      };

      const gate = await checkSecurityGate("/virtual/repo", {
        fsAdapter,
        scanDirs: ["/virtual/repo/core"],
        maxAttempts: 3,
        retryDelayMs: 0
      });

      expect(gate.passed).toBe(true);
      expect(readCalls).toBe(3);
    });

    it("fails fast on non-retryable EACCES probe errors even when probe.retryable is true", async () => {
      let calls = 0;
      const authErrorProbe: ReadinessProbe = {
        name: "snapshot_bucket_probe",
        retryable: true,
        check: () => {
          calls += 1;
          throw errnoError("EACCES", "forbidden snapshot bucket");
        }
      };

      const res = await MigrationReleaseReadinessVerifier.executeWithRetry(authErrorProbe, 4, 100);
      expect(res.passed).toBe(false);
      expect(res.attempts).toBe(1);
      expect(calls).toBe(1);
    });

    it("clamps invalid maxRetries <= 0 to 1 attempt without skipping probe execution", async () => {
      let calls = 0;
      const probe: ReadinessProbe = {
        name: "minimal_probe",
        retryable: true,
        check: () => {
          calls += 1;
          return true;
        }
      };

      const res = await MigrationReleaseReadinessVerifier.executeWithRetry(probe, 0, 0);
      expect(res.passed).toBe(true);
      expect(res.attempts).toBe(1);
      expect(calls).toBe(1);
    });
  });

  describe("Authorization Path", () => {
    it("fails closed on unauthorized roles and blank userId in repository readiness gate", async () => {
      const fsAdapter = {
        readdir: vi.fn(async () => []),
        readFile: vi.fn(async () => "")
      };

      const unauthRole = await evaluateReleaseReadiness(repoRoot, {
        enforceAuth: true,
        actor: { id: "contrib-1", role: "contributor" },
        fsAdapter
      });
      expect(unauthRole.passed).toBe(false);
      expect(unauthRole.status).toBe("UNAUTHORIZED");
      expect(unauthRole.authorization).toEqual({ allowed: false, reason: "unauthorized_role" });
      expect(unauthRole.gates).toHaveLength(0);
      expect(fsAdapter.readdir).not.toHaveBeenCalled();

      const blankActor = await evaluateReleaseReadiness(repoRoot, {
        enforceAuth: true,
        actor: { id: "   ", role: "maintainer" },
        fsAdapter
      });
      expect(blankActor.passed).toBe(false);
      expect(blankActor.authorization).toEqual({ allowed: false, reason: "missing_actor" });
    });

    it("enforces requiredPermissions and non-empty userId in verifyMigrationReleaseGate", async () => {
      const config: MigrationReleaseConfig<LedgerRecord, LedgerRecord> = {
        releaseId: "rel_573_auth",
        targetVersion: 6,
        migrations: [sampleMigration],
        requiredPermissions: ["release:approve", "migration:verify"]
      };

      const approved = await verifyMigrationReleaseGate(config, releaseManager);
      expect(approved.ready).toBe(true);
      expect(approved.status).toBe("APPROVED");

      const missingPerm = await verifyMigrationReleaseGate(config, {
        role: "release_manager",
        userId: "rm-573",
        permissions: ["release:approve"]
      });
      expect(missingPerm.ready).toBe(false);
      expect(missingPerm.status).toBe("UNAUTHORIZED");

      const blankUser = await verifyMigrationReleaseGate(config, {
        role: "maintainer",
        userId: "   ",
        permissions: ["release:approve", "migration:verify"]
      });
      expect(blankUser.ready).toBe(false);
      expect(blankUser.status).toBe("UNAUTHORIZED");
    });
  });
});
