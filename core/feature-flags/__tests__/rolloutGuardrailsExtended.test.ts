import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { err, ok } from "@/core/result/result";
import {
  getGlobalEmergencyKillSwitchRecord,
  isFeatureEnabled,
  recordFeatureFailure,
  resetRolloutEngine
} from "../flags";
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

describe("Issue #569: Sliding-window, progressive-ramp, and retry-safe rollout guardrails", () => {
  beforeEach(() => {
    resetRolloutEngine();
  });

  afterEach(() => {
    resetRolloutEngine();
  });

  describe("normal path: sliding window error detection and progressive ramp guardrails", () => {
    it("trips on a sudden burst in a bounded sliding window despite large historical successes", () => {
      const guard = createRolloutGuard({
        flag: "policySimulationPreview",
        riskTier: "high",
        percentage: 100,
        windowSize: 6,
        minSamples: 5,
        errorThresholdPercent: 30,
        maxConsecutiveFailures: 5
      });

      // 100 historical successes would dilute cumulative rate below 30%
      for (let i = 0; i < 100; i += 1) {
        guard.recordSuccess();
      }
      // Alternating failures (never hitting maxConsecutiveFailures=5) breach the 6-sample window (2/6 = 33.3%)
      expect(guard.recordFailure("rpc_502")).toBeNull();
      guard.recordSuccess();
      const report = guard.recordFailure("rpc_502");
      expect(report).not.toBeNull();
      expect(report?.rollbackTriggered).toBe(true);
      expect(guard.isTripped()).toBe(true);
      expect(isFeatureEnabled("policySimulationPreview")).toBe(false);
    });

    it("enforces maxStepPercent on ramp-up while always permitting rollback ramp-down", () => {
      const step1 = authorizedConfigureRollout(
        "safeOwnershipTransfer",
        MAINTAINER,
        { percentage: 20, allowedNetworks: ["testnet"] },
        { maxStepPercent: 25 }
      );
      expect(step1.ok).toBe(true);

      // Jumping 20% -> 80% (+60%) exceeds maxStepPercent (25%)
      const tooFast = authorizedConfigureRollout(
        "safeOwnershipTransfer",
        MAINTAINER,
        { percentage: 80, allowedNetworks: ["testnet"] },
        { maxStepPercent: 25 }
      );
      expect(tooFast.ok).toBe(false);
      if (!tooFast.ok) expect(tooFast.code).toBe("invalid_rollout_config");

      // Ramping down 20% -> 0% (rollback) is always allowed
      const rampDown = authorizedConfigureRollout(
        "safeOwnershipTransfer",
        MAINTAINER,
        { percentage: 0, allowedNetworks: ["testnet"] },
        { maxStepPercent: 25 }
      );
      expect(rampDown.ok).toBe(true);
    });
  });

  describe("failure paths: throwing consistency checks, bogus remediation, and active-kill ramp refusal", () => {
    it("catches exceptions in consistency checks and re-verifies claimed remediations", () => {
      const guard = createRolloutGuard(
        {
          flag: "contributorDiagnostics",
          riskTier: "critical",
          percentage: 100
        },
        {
          stateProvider: () => ({ fixed: false }),
          consistencyChecks: [
            {
              name: "throwing_check",
              description: "Simulates an unexpected check exception",
              check: () => {
                throw new Error("probe_crashed");
              }
            },
            {
              name: "unverified_remediation",
              description: "Remediation claims success without fixing state",
              check: (s) => ({ valid: s.fixed, violation: "still broken" }),
              remediate: () => ({ remediated: true, details: "claimed fixed" })
            }
          ]
        }
      );

      const report = guard.manualRollback("incident-99", "maintainer:ada");
      expect(report.rollbackTriggered).toBe(true);
      expect(report.postRollbackFlagDisabled).toBe(true);
      expect(report.stateConsistent).toBe(false);
      expect(report.violations).toEqual([
        "throwing_check: probe_crashed",
        "unverified_remediation: still broken"
      ]);
      expect(report.remediationsApplied).toEqual([]);
      expect(guard.getLastRollbackReport()).toEqual(report);
    });

    it("refuses upward ramp while kill-switch is active and rejects padded list overlaps", () => {
      authorizedGlobalKillSwitch(MAINTAINER, true, { reason: "incident-lock" });

      const blocked = authorizedConfigureRollout(
        "safeOwnershipTransfer",
        MAINTAINER,
        { percentage: 25 },
        { enforceActiveGuardrails: true }
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe("invalid_rollout_config");

      const paddedOverlap = authorizedConfigureRollout("safeOwnershipTransfer", MAINTAINER, {
        allowlist: [" GAAA "],
        blocklist: ["GAAA"]
      });
      expect(paddedOverlap.ok).toBe(false);
      if (!paddedOverlap.ok) expect(paddedOverlap.code).toBe("invalid_rollout_config");

      expect(() =>
        createRolloutGuard({
          flag: "safeOwnershipTransfer",
          riskTier: "high",
          percentage: 100,
          windowSize: 3,
          minSamples: 5
        })
      ).toThrow(RangeError);
    });
  });

  describe("retry and recovery paths: bounded executeWithRetry, circuit-breaker reset, and idempotent kill switch", () => {
    it("retries transient errors within budget and short-circuits immediately once guard trips", async () => {
      const guard = createRolloutGuard({
        flag: "policySimulationPreview",
        riskTier: "high",
        percentage: 100,
        maxConsecutiveFailures: 2
      });

      let calls = 0;
      const recovered = await guard.executeWithRetry(
        { subjectId: "acct-retry" },
        async (attempt) => {
          calls += 1;
          return attempt === 1 ? err("transient_timeout") : ok("ok-on-retry");
        },
        { maxAttempts: 3 }
      );
      expect(recovered).toEqual({ ok: true, value: "ok-on-retry" });
      expect(calls).toBe(2);

      // Now force 2 consecutive failures across a retry loop: attempt 3 must not execute
      let failCalls = 0;
      const tripped = await guard.executeWithRetry(
        { subjectId: "acct-retry" },
        async () => {
          failCalls += 1;
          return err("hard_fault");
        },
        { maxAttempts: 5 }
      );
      expect(tripped).toEqual({ ok: false, code: "hard_fault" });
      expect(failCalls).toBe(2);
      expect(guard.isTripped()).toBe(true);
    });

    it("resets both guard window and flag circuit breaker on resetAfterRecovery", () => {
      const guard = createRolloutGuard({
        flag: "detailedFriendbotClassification",
        riskTier: "high",
        percentage: 100,
        windowSize: 4,
        minSamples: 2,
        errorThresholdPercent: 50,
        maxConsecutiveFailures: 2
      });

      // Trip the underlying flag circuit breaker too
      for (let i = 0; i < 5; i += 1) {
        recordFeatureFailure("detailedFriendbotClassification");
      }
      guard.manualRollback("breaker+guard tripped", "maintainer:ada");
      expect(isFeatureEnabled("detailedFriendbotClassification")).toBe(false);

      const reset = guard.resetAfterRecovery(MAINTAINER, "root cause fixed");
      expect(reset).toEqual({ ok: true, value: true });
      expect(isFeatureEnabled("detailedFriendbotClassification")).toBe(true);
      expect(guard.getMetrics().total).toBe(0);
    });

    it("keeps original incident record intact when global kill switch is retried", () => {
      expect(
        authorizedGlobalKillSwitch(MAINTAINER, true, { reason: "initial-incident" })
      ).toEqual({ ok: true, value: { active: true } });
      const initial = getGlobalEmergencyKillSwitchRecord();

      expect(
        authorizedGlobalKillSwitch(
          { role: "maintainer", userId: "maintainer:second" },
          true,
          { reason: "duplicate-retry" }
        )
      ).toEqual({ ok: true, value: { active: true } });

      expect(getGlobalEmergencyKillSwitchRecord()).toEqual(initial);
    });
  });

  describe("authorization paths", () => {
    it("denies unauthorized operators attempting progressive rollout updates", () => {
      expect(
        authorizedConfigureRollout(
          "safeOwnershipTransfer",
          VIEWER,
          { percentage: 10 },
          { maxStepPercent: 25, enforceActiveGuardrails: true }
        )
      ).toEqual({ ok: false, code: "permission_denied" });
    });
  });
});
