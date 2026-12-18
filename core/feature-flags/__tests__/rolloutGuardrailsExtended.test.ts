import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { err, ok } from "@/core/result/result";
import { resetRolloutEngine, isFeatureEnabled } from "../flags";
import {
  authorizedConfigureRollout,
  authorizedGlobalKillSwitch,
  createRolloutGuard
} from "../rollout-guard";

const MAINTAINER = { role: "maintainer", userId: "maintainer:ada" } as const;
const VIEWER = { role: "viewer", userId: "viewer:bob" } as const;

describe("Issue #518: Feature rollout guardrails", () => {
  beforeEach(() => {
    resetRolloutEngine();
  });

  afterEach(() => {
    resetRolloutEngine();
  });

  describe("normal path: guarded execution, config updates, and global kill switch", () => {
    it("executes guarded work when enabled and tracks success/failure metrics", async () => {
      const guard = createRolloutGuard({
        flag: "policySimulationPreview",
        riskTier: "high",
        percentage: 100,
        maxConsecutiveFailures: 2
      });

      const res = await guard.execute({ subjectId: "acct-1" }, async () => ok("ran"));
      expect(res).toEqual({ ok: true, value: "ran" });
      expect(guard.getMetrics().successes).toBe(1);
      expect(guard.isTripped()).toBe(false);
    });

    it("applies validated rollout config and returns previous config for rollback", () => {
      const first = authorizedConfigureRollout("safeOwnershipTransfer", MAINTAINER, {
        percentage: 25,
        allowedNetworks: ["testnet"],
        errorThresholdPercent: 15,
        minErrorSamples: 10
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const second = authorizedConfigureRollout("safeOwnershipTransfer", MAINTAINER, {
        percentage: 50,
        allowedNetworks: ["testnet", "mainnet"]
      });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.value.previousConfig?.percentage).toBe(25);
    });

    it("toggles global kill switch with reason and restores flags on clear", () => {
      const enabled = authorizedGlobalKillSwitch(MAINTAINER, true, { reason: "incident-42" });
      expect(enabled).toEqual({ ok: true, value: { active: true } });
      expect(isFeatureEnabled("safeOwnershipTransfer")).toBe(false);

      const cleared = authorizedGlobalKillSwitch(MAINTAINER, false, { reason: "resolved" });
      expect(cleared).toEqual({ ok: true, value: { active: false } });
      expect(isFeatureEnabled("safeOwnershipTransfer")).toBe(true);
    });
  });

  describe("failure paths: invalid configs and automatic trip on threshold breach", () => {
    it("rejects out-of-range percentages, overlapping lists, and bad thresholds", () => {
      const invalid = authorizedConfigureRollout("safeOwnershipTransfer", MAINTAINER, {
        percentage: 150,
        errorThresholdPercent: 0,
        minErrorSamples: 0,
        allowlist: ["GAAA"],
        blocklist: ["GAAA"]
      });
      expect(invalid.ok).toBe(false);
      if (!invalid.ok) {
        expect(invalid.code).toBe("invalid_rollout_config");
        expect(invalid.detail).toHaveLength(4);
      }
    });

    it("trips guard automatically on consecutive errors and blocks subsequent execute calls", async () => {
      const guard = createRolloutGuard({
        flag: "policySimulationPreview",
        riskTier: "critical",
        percentage: 100,
        maxConsecutiveFailures: 2
      });

      await guard.execute(undefined, async () => err("upstream_timeout"));
      expect(guard.isTripped()).toBe(false);

      await guard.execute(undefined, async () => {
        throw new Error("boom");
      });
      expect(guard.isTripped()).toBe(true);

      let invokedAfterTrip = false;
      const blocked = await guard.execute(undefined, async () => {
        invokedAfterTrip = true;
        return ok("should-not-run");
      });
      expect(invokedAfterTrip).toBe(false);
      expect(blocked).toEqual({ ok: false, code: "rollout_disabled" });
    });
  });

  describe("retry and recovery paths: consistency-verified reset", () => {
    it("blocks reset when consistency checks still fail and recovers once consistent", async () => {
      let consistent = false;
      const guard = createRolloutGuard(
        {
          flag: "contributorDiagnostics",
          riskTier: "high",
          percentage: 100,
          maxConsecutiveFailures: 1
        },
        {
          stateProvider: () => ({ healthy: consistent }),
          consistencyChecks: [
            {
              name: "state_clean",
              description: "System state must be healthy before re-enabling",
              check: (s) => ({ valid: s.healthy, violation: s.healthy ? undefined : "unhealthy" })
            }
          ]
        }
      );

      await guard.execute(undefined, async () => err("fault"));
      expect(guard.isTripped()).toBe(true);

      const failedReset = guard.resetAfterRecovery(MAINTAINER, "retry recovery");
      expect(!failedReset.ok && failedReset.code).toBe("recovery_inconsistent");
      expect(guard.isTripped()).toBe(true);

      consistent = true;
      const recovered = guard.resetAfterRecovery(MAINTAINER, "state verified");
      expect(recovered).toEqual({ ok: true, value: true });
      expect(guard.isTripped()).toBe(false);

      const afterRecovery = await guard.execute(undefined, async () => ok("restored"));
      expect(afterRecovery).toEqual({ ok: true, value: "restored" });
    });
  });

  describe("authorization paths", () => {
    it("denies unauthorized callers on configure, global kill switch, and resetAfterRecovery", () => {
      expect(authorizedConfigureRollout("safeOwnershipTransfer", VIEWER, { percentage: 10 })).toEqual({
        ok: false,
        code: "permission_denied"
      });
      expect(authorizedGlobalKillSwitch(VIEWER, true, { reason: "test" })).toEqual({
        ok: false,
        code: "permission_denied"
      });

      const guard = createRolloutGuard({ flag: "safeOwnershipTransfer", riskTier: "low", percentage: 100 });
      guard.manualRollback("trip", "maintainer");
      expect(guard.resetAfterRecovery(VIEWER, "bypass")).toEqual({
        ok: false,
        code: "permission_denied"
      });
    });
  });
});
