import { describe, expect, it } from "vitest";
import { err, ok } from "@/core/result/result";
import {
  DUPLICATE_SUBMISSION_PERMISSION,
  createIdempotencyStore,
  runAbandonAndRetryScenario,
  runConcurrentExpiryRaceScenario,
  runConflictingSubmissionScenario,
  runCrossOperationConflictScenario,
  runDuplicateSubmissionRetry,
  runDuplicateSubmissionScenario,
  runMixedActorRaceScenario,
  runStaggeredDuplicateWavesScenario
} from "../index";

const MAINTAINER = { role: "maintainer", id: "maintainer:ada" } as const;
const SERVICE = { role: "service", id: "service:worker" } as const;
const VIEWER = { role: "viewer", id: "viewer:eve" } as const;

describe("Issue #516: Duplicate-submission concurrency coverage", () => {
  describe("normal path: in-flight contention and post-completion replay", () => {
    it("blocks concurrent in-flight duplicates and replays completed outcome to wave 2", async () => {
      const store = createIdempotencyStore();
      const report = await runStaggeredDuplicateWavesScenario<string>({
        store,
        key: "wave-key-1",
        operation: "payment.submit",
        request: { amount: 100, asset: "XLM" },
        actor: MAINTAINER,
        wave1Concurrency: 5,
        wave2Concurrency: 4,
        run: async () => ok("tx-hash-1")
      });

      expect(report.authorized).toBe(true);
      expect(report.executions).toBe(1);
      expect(report.wave1InFlight).toBe(4);
      expect(report.wave2Replays).toBe(4);
      expect(report.failures).toEqual([]);
      expect(report.value).toBe("tx-hash-1");
    });
  });

  describe("failure paths: conflicting payloads and thrown exceptions", () => {
    it("rejects concurrent mismatched payloads with idempotency_key_conflict", async () => {
      const store = createIdempotencyStore();
      const report = await runConflictingSubmissionScenario<string>({
        store,
        key: "conflict-key-1",
        operation: "payment.submit",
        primaryRequest: { amount: 100, destination: "GAAA" },
        conflictingRequest: { amount: 999, destination: "GZZZ" },
        actor: SERVICE,
        conflictAttempts: 4,
        run: async () => ok("primary-receipt")
      });

      expect(report.authorized).toBe(true);
      expect(report.executions).toBe(1);
      expect(report.conflicts).toBe(4);
      expect(report.failures).toEqual([]);
      expect(report.value).toBe("primary-receipt");
    });

    it("records thrown errors as failed so duplicate attempts do not re-execute", async () => {
      const store = createIdempotencyStore();
      let executions = 0;

      const first = await runDuplicateSubmissionScenario<string>({
        store,
        key: "crash-key-1",
        operation: "payment.submit",
        request: { amount: 50 },
        actor: MAINTAINER,
        concurrency: 3,
        run: async () => {
          executions += 1;
          throw new TypeError("network_socket_reset");
        }
      });

      expect(first.executions).toBe(1);
      expect(first.failures).toContain("TypeError");

      const replay = await runDuplicateSubmissionScenario<string>({
        store,
        key: "crash-key-1",
        operation: "payment.submit",
        request: { amount: 50 },
        actor: MAINTAINER,
        concurrency: 2,
        run: async () => {
          executions += 1;
          return ok("should-not-run");
        }
      });

      expect(replay.executions).toBe(0);
      expect(replay.failures).toEqual(["TypeError", "TypeError"]);
      expect(executions).toBe(1);
    });
  });

  describe("retry and recovery paths", () => {
    it("recovers cleanly on a derived retry key after a failed concurrent wave", async () => {
      const store = createIdempotencyStore();
      const report = await runDuplicateSubmissionRetry<string>({
        store,
        key: "recover-key-1",
        operation: "payment.submit",
        request: { amount: 75 },
        actor: SERVICE,
        failedRun: async () => err("horizon_unavailable"),
        recoveredRun: async () => ok("recovered-receipt")
      });

      expect(report.recovered).toBe(true);
      expect(report.totalExecutions).toBe(2);
      expect(report.first.failures).toContain("horizon_unavailable");
      expect(report.second.value).toBe("recovered-receipt");
    });
  });

  describe("authorization paths under concurrency", () => {
    it("prevents unauthorized callers from claiming or poisoning a shared key", async () => {
      const store = createIdempotencyStore();
      const report = await runMixedActorRaceScenario<string>({
        store,
        key: "race-auth-1",
        operation: "payment.submit",
        request: { amount: 10 },
        unauthorizedActors: [VIEWER, { role: "viewer", permissions: [] }],
        authorizedActor: MAINTAINER,
        run: async () => ok("auth-winner")
      });

      expect(report.unauthorizedRejected).toBe(2);
      expect(report.authorizedExecutions).toBe(1);
      expect(report.value).toBe("auth-winner");

      const conflictCheck = await runConflictingSubmissionScenario<string>({
        store,
        key: "race-auth-denied",
        operation: "payment.submit",
        primaryRequest: { a: 1 },
        conflictingRequest: { a: 2 },
        actor: VIEWER,
        run: async () => ok("never")
      });
      expect(conflictCheck.authorized).toBe(false);
      expect(conflictCheck.executions).toBe(0);
    });
  });
});

describe("Issue #567: Duplicate-submission concurrency edge cases and recovery", () => {
  const DELEGATED = {
    role: "viewer",
    id: "viewer:delegated",
    permissions: [DUPLICATE_SUBMISSION_PERMISSION]
  } as const;

  describe("normal path: deterministic in-flight contention with mixed actors", () => {
    it("counts authorizedInFlight deterministically while blocking unauthorized interleaving", async () => {
      const store = createIdempotencyStore();
      const report = await runMixedActorRaceScenario<string>({
        store,
        key: "mixed-barrier-key-1",
        operation: "soroban.sendTransaction",
        request: { sequence: "1001" },
        unauthorizedActors: [VIEWER, { role: "guest" }],
        authorizedActor: DELEGATED,
        run: async () => ok("tx-submitted")
      });

      expect(report.unauthorizedRejected).toBe(2);
      expect(report.authorizedExecutions).toBe(1);
      expect(report.authorizedInFlight).toBe(1);
      expect(report.value).toBe("tx-submitted");
    });
  });

  describe("failure paths: cross-operation collision and concurrent expiry race", () => {
    it("rejects concurrent cross-operation key reuse with idempotency_key_conflict", async () => {
      const store = createIdempotencyStore();
      const report = await runCrossOperationConflictScenario<string>({
        store,
        key: "cross-op-key-1",
        primaryOperation: "payment.submit",
        conflictingOperation: "trustline.update",
        request: { account: "GAAA", asset: "USDC" },
        actor: MAINTAINER,
        conflictAttempts: 5,
        run: async () => ok("payment-ok")
      });

      expect(report.authorized).toBe(true);
      expect(report.executions).toBe(1);
      expect(report.conflicts).toBe(5);
      expect(report.failures).toEqual([]);
      expect(report.value).toBe("payment-ok");
    });

    it("rejects every concurrent late retry after expiry without silent re-execution", async () => {
      let clock = 1_700_000_000_000;
      const store = createIdempotencyStore({ ttlMs: 1_000, now: () => clock });

      const report = await runConcurrentExpiryRaceScenario<string>({
        store,
        key: "expiry-race-key-1",
        freshKey: "expiry-race-key-2",
        operation: "soroban.sendTransaction",
        request: { hash: "abc123" },
        actor: SERVICE,
        advancePastExpiry: () => {
          clock += 2_000;
        },
        expiredConcurrency: 6,
        run: async () => ok("tx-final")
      });

      expect(report.authorized).toBe(true);
      expect(report.initialExecutions).toBe(1);
      expect(report.expiredRejections).toBe(6);
      expect(report.expiredExecutions).toBe(0);
      expect(report.recoveryExecutions).toBe(1);
      expect(report.recovered).toBe(true);
      expect(report.value).toBe("tx-final");
    });
  });

  describe("retry and rollback paths: pre-commit abandon vs post-commit failure", () => {
    it("releases an abandoned pre-commit claim so a concurrent retry wave executes once", async () => {
      const store = createIdempotencyStore();
      const report = await runAbandonAndRetryScenario<string>({
        store,
        key: "abandon-retry-key-1",
        operation: "soroban.sendTransaction",
        request: { sequence: "42" },
        actor: SERVICE,
        retryConcurrency: 5,
        run: async () => ok("reclaimed-ok")
      });

      expect(report.authorized).toBe(true);
      expect(report.abandoned).toBe(true);
      expect(report.recovered).toBe(true);
      expect(report.retry.executions).toBe(1);
      expect(report.retry.inFlight + report.retry.replays).toBe(4);
      expect(report.retry.value).toBe("reclaimed-ok");
    });
  });

  describe("authorization paths across new concurrency scenarios", () => {
    it("denies unauthorized actors before touching the idempotency store", async () => {
      const store = createIdempotencyStore();

      const crossOp = await runCrossOperationConflictScenario<string>({
        store,
        key: "unauth-cross-op-1",
        primaryOperation: "payment.submit",
        conflictingOperation: "trustline.update",
        actor: VIEWER,
        run: async () => ok("never")
      });
      expect(crossOp.authorized).toBe(false);
      expect(crossOp.executions).toBe(0);

      const abandoned = await runAbandonAndRetryScenario<string>({
        store,
        key: "unauth-abandon-1",
        operation: "payment.submit",
        actor: VIEWER,
        run: async () => ok("never")
      });
      expect(abandoned.authorized).toBe(false);
      expect(abandoned.abandoned).toBe(false);

      const expiry = await runConcurrentExpiryRaceScenario<string>({
        store,
        key: "unauth-expiry-1",
        freshKey: "unauth-expiry-2",
        operation: "payment.submit",
        actor: VIEWER,
        advancePastExpiry: () => undefined,
        run: async () => ok("never")
      });
      expect(expiry.authorized).toBe(false);
      expect(expiry.initialExecutions).toBe(0);
      expect(store.list()).toHaveLength(0);
    });
  });
});
