import { describe, expect, it } from "vitest";
import {
  PolicySimulator,
  comparePolicyChange,
  computeSimulationSnapshotDigest,
  previewPolicyAffectedRecordsPage,
  previewPolicyWithRecordDiffs,
  verifySimulationSnapshotDigest
} from "../index";
import type { PolicyDefinition, SimulationTargetRecord } from "../types";

const MAINTAINER = { role: "maintainer", userId: "maintainer:ada" } as const;
const VIEWER = { role: "viewer", userId: "viewer:bob" } as const;

const BASELINE_POLICY: PolicyDefinition = {
  id: "pol-base",
  name: "Baseline",
  description: "Current operational limits",
  scope: "global",
  version: 1,
  rules: [],
  parameters: {
    maxBaseFeeStroops: 2000,
    minMasterWeight: 1,
    maxJobRetries: 5
  }
};

const STRICT_POLICY: PolicyDefinition = {
  id: "pol-strict",
  name: "Strict Rollout",
  description: "Tighter fee, job retry, and Soroban limits",
  scope: "global",
  version: 2,
  rules: [],
  parameters: {
    maxBaseFeeStroops: 1000,
    minMasterWeight: 1,
    requireSorobanSimulation: true,
    maxJobRetries: 2,
    disallowedJobKinds: ["unsafe_backfill"]
  }
};

const RECORDS: readonly SimulationTargetRecord[] = [
  { id: "tx-1", type: "transaction", attributes: { feeStroops: 1500, operations: ["payment"] } },
  { id: "tx-2", type: "transaction", attributes: { feeStroops: 2500, operations: ["payment"] } },
  { id: "acc-1", type: "account", attributes: { masterWeight: 0, subentryCount: 3 } },
  { id: "con-1", type: "contract", attributes: { simulationPassed: false } },
  { id: "job-1", type: "job", attributes: { kind: "sync", retries: 3, runtimeMs: 500 } },
  { id: "job-2", type: "job", attributes: { kind: "unsafe_backfill", retries: 0, runtimeMs: 200 } }
];

describe("Issue #505: Policy simulation with affected-record preview", () => {
  describe("normal path: multi-entity diffs, job rules, pagination, and delta preview", () => {
    it("evaluates job rules, strictMode, and maxSideEffects in PolicySimulator", () => {
      const report = PolicySimulator.simulate(STRICT_POLICY, RECORDS, {
        now: 1_700_000_000_000,
        strictMode: true,
        maxSideEffects: 2
      });

      expect(report.isReadOnlyVerified).toBe(true);
      expect(report.totalAffected).toBe(6);
      expect(report.sideEffects).toHaveLength(2);
      expect(report.operationalWarnings.some((w) => w.includes("truncated to 2"))).toBe(true);
      expect(report.executionPlan.recommendedAction).toBe("block");
    });

    it("produces accurate field-level before/after diffs across entity types", () => {
      const res = previewPolicyWithRecordDiffs(MAINTAINER, {
        policy: STRICT_POLICY,
        records: RECORDS,
        maxExamples: 10
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const job1 = res.value.examples.find((e) => e.id === "job-1");
      expect(job1?.diffs?.[0]).toMatchObject({ field: "retries", before: 3, after: 2 });

      const con1 = res.value.examples.find((e) => e.id === "con-1");
      expect(con1?.diffs?.[0]).toMatchObject({ field: "simulationPassed", before: false, after: true });
    });

    it("pages through affected records deterministically via cursor", () => {
      const page1 = previewPolicyAffectedRecordsPage(MAINTAINER, {
        policy: STRICT_POLICY,
        records: RECORDS,
        pageSize: 2,
        now: 1_700_000_000_000
      });
      expect(page1.ok).toBe(true);
      if (!page1.ok) return;

      expect(page1.value.items).toHaveLength(2);
      expect(page1.value.totalAffected).toBe(6);
      expect(page1.value.hasMore).toBe(true);
      expect(page1.value.nextCursor).toBeTruthy();

      const page2 = previewPolicyAffectedRecordsPage(MAINTAINER, {
        policy: STRICT_POLICY,
        records: RECORDS,
        pageSize: 2,
        cursor: page1.value.nextCursor ?? undefined,
        now: 1_700_000_000_000
      });
      expect(page2.ok).toBe(true);
      if (!page2.ok) return;

      const seenIds = new Set([...page1.value.items, ...page2.value.items].map((i) => i.id));
      expect(seenIds.size).toBe(4);
    });

    it("compares baseline vs proposed policy and identifies newly affected and resolved records", () => {
      const relaxedPolicy: PolicyDefinition = {
        ...BASELINE_POLICY,
        id: "pol-relaxed",
        version: 2,
        parameters: { maxBaseFeeStroops: 5000, minMasterWeight: 0, maxJobRetries: 10 }
      };

      const tighterDelta = comparePolicyChange(MAINTAINER, {
        currentPolicy: BASELINE_POLICY,
        proposedPolicy: STRICT_POLICY,
        records: RECORDS,
        now: 1_700_000_000_000
      });
      expect(tighterDelta.ok).toBe(true);
      if (!tighterDelta.ok) return;

      expect(tighterDelta.value.unchangedAffectedIds).toEqual(expect.arrayContaining(["acc-1", "tx-2"]));
      expect(tighterDelta.value.newlyAffectedIds).toEqual(
        expect.arrayContaining(["tx-1", "con-1", "job-1", "job-2"])
      );
      expect(tighterDelta.value.resolvedIds).toEqual([]);

      const relaxedDelta = comparePolicyChange(MAINTAINER, {
        currentPolicy: BASELINE_POLICY,
        proposedPolicy: relaxedPolicy,
        records: RECORDS,
        now: 1_700_000_000_000
      });
      expect(relaxedDelta.ok).toBe(true);
      if (relaxedDelta.ok) {
        expect(relaxedDelta.value.resolvedIds).toEqual(["acc-1", "tx-2"]);
      }
    });
  });

  describe("failure paths: invalid pagination, malformed cursors, and invalid policy delta", () => {
    it("rejects out-of-range pageSize and malformed cursors", () => {
      const badSize = previewPolicyAffectedRecordsPage(MAINTAINER, {
        policy: STRICT_POLICY,
        records: RECORDS,
        pageSize: 101
      });
      expect(!badSize.ok && badSize.code).toBe("invalid_pagination");

      const badCursor = previewPolicyAffectedRecordsPage(MAINTAINER, {
        policy: STRICT_POLICY,
        records: RECORDS,
        cursor: "invalid-cursor"
      });
      expect(!badCursor.ok && badCursor.code).toBe("invalid_cursor");
    });

    it("rejects invalid currentPolicy or proposedPolicy in comparePolicyChange", () => {
      const res = comparePolicyChange(MAINTAINER, {
        currentPolicy: { ...BASELINE_POLICY, id: "" },
        proposedPolicy: STRICT_POLICY,
        records: RECORDS
      });
      expect(!res.ok && res.code).toBe("invalid_policy");
      if (!res.ok) expect(res.detail?.[0]).toContain("currentPolicy:");
    });
  });

  describe("retry and drift-detection paths: snapshot digest invariance", () => {
    it("produces order-independent snapshot digests and flags drifted snapshots", () => {
      const digest1 = computeSimulationSnapshotDigest(RECORDS);
      const digest2 = computeSimulationSnapshotDigest([...RECORDS].reverse());
      expect(digest1).toBe(digest2);
      expect(verifySimulationSnapshotDigest(RECORDS, digest1)).toBe(true);

      const mutated = RECORDS.map((r) =>
        r.id === "tx-1" ? { ...r, attributes: { ...r.attributes, feeStroops: 9999 } } : r
      );
      expect(verifySimulationSnapshotDigest(mutated, digest1)).toBe(false);
    });
  });

  describe("authorization paths", () => {
    it("denies unauthorized callers on paginated preview and policy delta comparison", () => {
      expect(
        previewPolicyAffectedRecordsPage(VIEWER, { policy: STRICT_POLICY, records: RECORDS })
      ).toEqual({ ok: false, code: "permission_denied" });

      expect(
        comparePolicyChange(VIEWER, {
          currentPolicy: BASELINE_POLICY,
          proposedPolicy: STRICT_POLICY,
          records: RECORDS
        })
      ).toEqual({ ok: false, code: "permission_denied" });
    });
  });
});
