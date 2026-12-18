/**
 * Duplicate-submission concurrency coverage (#456).
 *
 * The idempotency store already guarantees that a claimed key is executed
 * once. This module does not change that contract — it makes the guarantee
 * executable and observable. A vertical slice that can only be tested by
 * reading the store internals is a slice that will regress silently.
 *
 * `runDuplicateSubmissionScenario` fires several logically identical attempts
 * at one key and counts what actually happened: executions, replays, in-flight
 * rejections, conflicts and recorded failures. Authorization is checked before
 * a key is claimed, so an unprivileged caller cannot consume one.
 *
 * `runDuplicateSubmissionRetry` covers the recovery path: a failed attempt is
 * recorded (a retry on the same key replays that failure by design), so a real
 * retry uses a derived key and must execute exactly once more.
 *
 * No side effect is rolled back here. The rollback guarantee is that a
 * duplicate never starts a second side effect; recovery is a new, separately
 * keyed attempt.
 */

import { err, ok, type Result } from "@/core/result/result";
import {
  withIdempotency,
  type IdempotentOutcome,
  type IdempotencyStore
} from "./idempotency";

export const DUPLICATE_SUBMISSION_PERMISSION = "ops:submit";

export interface SubmissionActor {
  readonly role: string;
  readonly id?: string;
  readonly permissions?: readonly string[];
}

export type SubmissionAuthorizationErrorCode = "duplicate_submission_unauthorized";

/** Maintainers and services submit directly; other roles need an explicit grant. */
export function authorizeSubmission(actor: SubmissionActor): Result<true, SubmissionAuthorizationErrorCode> {
  if (actor.role === "maintainer" || actor.role === "service") return ok(true);
  if ((actor.permissions ?? []).includes(DUPLICATE_SUBMISSION_PERMISSION)) return ok(true);
  return err("duplicate_submission_unauthorized");
}

export interface DuplicateSubmissionReport<T> {
  readonly authorized: boolean;
  readonly attempts: number;
  /** How many times the supplied side-effect function was actually invoked. */
  readonly executions: number;
  readonly replays: number;
  readonly inFlight: number;
  readonly conflicts: number;
  readonly failures: readonly string[];
  readonly value?: T;
}

export interface DuplicateSubmissionRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string | undefined;
  readonly operation: string;
  readonly request?: unknown;
  readonly actor: SubmissionActor;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
  /** Clamped to 1–64. Defaults to 4. */
  readonly concurrency?: number;
}

function boundedConcurrency(value: number | undefined): number {
  if (!Number.isFinite(value)) return 4;
  return Math.max(1, Math.min(64, Math.floor(value as number)));
}

/**
 * Run `concurrency` identical attempts against one idempotency key. Because
 * `begin` claims the key synchronously, exactly one attempt should execute;
 * the rest are reported as in-flight or replayed according to when they land.
 */
export async function runDuplicateSubmissionScenario<T>(
  input: DuplicateSubmissionRequest<T>
): Promise<DuplicateSubmissionReport<T>> {
  const attempts = boundedConcurrency(input.concurrency);
  const authorization = authorizeSubmission(input.actor);
  if (!authorization.ok) {
    return {
      authorized: false,
      attempts,
      executions: 0,
      replays: 0,
      inFlight: 0,
      conflicts: 0,
      failures: [authorization.code]
    };
  }

  let executions = 0;
  let replays = 0;
  let inFlight = 0;
  let conflicts = 0;
  const failures: string[] = [];
  let value: T | undefined;

  const outcomes = await Promise.allSettled(
    Array.from({ length: attempts }, () =>
      withIdempotency<T>(input.store, {
        key: input.key,
        operation: input.operation,
        request: input.request,
        run: async () => {
          executions += 1;
          return input.run();
        }
      })
    )
  );

  for (const settled of outcomes) {
    if (settled.status === "rejected") {
      failures.push("duplicate_submission_crashed");
      continue;
    }
    const result: Result<IdempotentOutcome<T>, string> = settled.value;
    if (result.ok) {
      if (result.value.replayed) {
        replays += 1;
        if (value === undefined) value = result.value.value;
      } else {
        value = result.value.value;
      }
      continue;
    }
    switch (result.code) {
      case "idempotency_in_flight":
        inFlight += 1;
        break;
      case "idempotency_key_conflict":
        conflicts += 1;
        break;
      default:
        failures.push(result.code);
    }
  }

  return {
    authorized: true,
    attempts,
    executions,
    replays,
    inFlight,
    conflicts,
    failures,
    ...(value === undefined ? {} : { value })
  };
}

export interface DuplicateSubmissionRetryRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly operation: string;
  readonly request?: unknown;
  readonly actor: SubmissionActor;
  readonly failedRun: () => Result<T, string> | Promise<Result<T, string>>;
  readonly recoveredRun: () => Result<T, string> | Promise<Result<T, string>>;
}

export interface DuplicateSubmissionRetryReport<T> {
  readonly retryKey: string;
  readonly first: DuplicateSubmissionReport<T>;
  readonly second: DuplicateSubmissionReport<T>;
  readonly recovered: boolean;
  readonly totalExecutions: number;
}

/**
 * Cover the retry/rollback path. A recorded failure is intentionally replayed
 * on its original key, so the retry uses a derived key rather than pretending
 * the first attempt never happened.
 */
export async function runDuplicateSubmissionRetry<T>(
  input: DuplicateSubmissionRetryRequest<T>
): Promise<DuplicateSubmissionRetryReport<T>> {
  const retryKey = `${input.key}:retry`;
  const common = {
    store: input.store,
    operation: input.operation,
    request: input.request,
    actor: input.actor,
    concurrency: 2
  };

  const first = await runDuplicateSubmissionScenario<T>({
    ...common,
    key: input.key,
    run: input.failedRun
  });
  const second = await runDuplicateSubmissionScenario<T>({
    ...common,
    key: retryKey,
    run: input.recoveredRun
  });

  return {
    retryKey,
    first,
    second,
    recovered: second.authorized && second.executions === 1 && second.failures.length === 0,
    totalExecutions: first.executions + second.executions
  };
}

export interface ConflictingSubmissionRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly operation: string;
  readonly primaryRequest: unknown;
  readonly conflictingRequest: unknown;
  readonly actor: SubmissionActor;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
  readonly conflictAttempts?: number;
}

export interface ConflictingSubmissionReport<T> {
  readonly authorized: boolean;
  readonly executions: number;
  readonly conflicts: number;
  readonly failures: readonly string[];
  readonly value?: T;
}

/**
 * Fires a primary submission concurrently with conflicting payloads sharing the
 * same idempotency key. Verifies the winner executes once and every mismatched
 * payload is rejected as `idempotency_key_conflict`.
 */
export async function runConflictingSubmissionScenario<T>(
  input: ConflictingSubmissionRequest<T>
): Promise<ConflictingSubmissionReport<T>> {
  const auth = authorizeSubmission(input.actor);
  if (!auth.ok) {
    return {
      authorized: false,
      executions: 0,
      conflicts: 0,
      failures: [auth.code]
    };
  }

  const conflictAttempts = Math.max(1, Math.min(32, Math.floor(input.conflictAttempts ?? 3)));
  let executions = 0;
  let conflicts = 0;
  const failures: string[] = [];
  let value: T | undefined;

  // Claim and start primary request first, then race conflicting payloads against it.
  const primaryPromise = withIdempotency<T>(input.store, {
    key: input.key,
    operation: input.operation,
    request: input.primaryRequest,
    run: async () => {
      executions += 1;
      return input.run();
    }
  });

  const conflictPromises = Array.from({ length: conflictAttempts }, () =>
    withIdempotency<T>(input.store, {
      key: input.key,
      operation: input.operation,
      request: input.conflictingRequest,
      run: async () => {
        executions += 1;
        return input.run();
      }
    })
  );

  const [primaryOutcome, ...conflictOutcomes] = await Promise.all([
    primaryPromise,
    ...conflictPromises
  ]);

  if (primaryOutcome.ok) {
    value = primaryOutcome.value.value;
  } else {
    failures.push(primaryOutcome.code);
  }

  for (const outcome of conflictOutcomes) {
    if (!outcome.ok && outcome.code === "idempotency_key_conflict") {
      conflicts += 1;
    } else if (!outcome.ok) {
      failures.push(outcome.code);
    }
  }

  return {
    authorized: true,
    executions,
    conflicts,
    failures,
    ...(value === undefined ? {} : { value })
  };
}

export interface StaggeredWaveScenarioRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly operation: string;
  readonly request?: unknown;
  readonly actor: SubmissionActor;
  readonly wave1Concurrency?: number;
  readonly wave2Concurrency?: number;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
}

export interface StaggeredWaveScenarioReport<T> {
  readonly authorized: boolean;
  readonly executions: number;
  readonly wave1InFlight: number;
  readonly wave2Replays: number;
  readonly failures: readonly string[];
  readonly value?: T;
}

/**
 * Deterministically exercises both concurrent in-flight lock contention (Wave 1)
 * and post-completion duplicate replay (Wave 2) using an explicit microtask barrier.
 */
export async function runStaggeredDuplicateWavesScenario<T>(
  input: StaggeredWaveScenarioRequest<T>
): Promise<StaggeredWaveScenarioReport<T>> {
  const auth = authorizeSubmission(input.actor);
  if (!auth.ok) {
    return {
      authorized: false,
      executions: 0,
      wave1InFlight: 0,
      wave2Replays: 0,
      failures: [auth.code]
    };
  }

  const wave1Count = boundedConcurrency(input.wave1Concurrency);
  const wave2Count = boundedConcurrency(input.wave2Concurrency);

  let releaseExecution!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseExecution = resolve;
  });

  let executions = 0;
  let wave1InFlight = 0;
  let wave2Replays = 0;
  const failures: string[] = [];
  let value: T | undefined;

  const wave1Promises = Array.from({ length: wave1Count }, () =>
    withIdempotency<T>(input.store, {
      key: input.key,
      operation: input.operation,
      request: input.request,
      run: async () => {
        executions += 1;
        await gate;
        return input.run();
      }
    })
  );

  // Allow Wave 1 callers to contend on the in-flight key before releasing the first run.
  await Promise.resolve();
  releaseExecution();

  const wave1Outcomes = await Promise.all(wave1Promises);
  for (const outcome of wave1Outcomes) {
    if (outcome.ok) {
      if (value === undefined) value = outcome.value.value;
    } else if (outcome.code === "idempotency_in_flight") {
      wave1InFlight += 1;
    } else {
      failures.push(outcome.code);
    }
  }

  const wave2Outcomes = await Promise.all(
    Array.from({ length: wave2Count }, () =>
      withIdempotency<T>(input.store, {
        key: input.key,
        operation: input.operation,
        request: input.request,
        run: async () => {
          executions += 1;
          return input.run();
        }
      })
    )
  );

  for (const outcome of wave2Outcomes) {
    if (outcome.ok && outcome.value.replayed) {
      wave2Replays += 1;
      if (value === undefined) value = outcome.value.value;
    } else if (!outcome.ok) {
      failures.push(outcome.code);
    }
  }

  return {
    authorized: true,
    executions,
    wave1InFlight,
    wave2Replays,
    failures,
    ...(value === undefined ? {} : { value })
  };
}

export interface MixedActorRaceReport<T> {
  readonly unauthorizedRejected: number;
  readonly authorizedExecutions: number;
  readonly authorizedReplays: number;
  readonly authorizedInFlight: number;
  readonly value?: T;
}

/**
 * Races unauthorized actors alongside authorized actors on the same idempotency key,
 * proving unauthorized callers cannot claim, block, or poison the key.
 */
export async function runMixedActorRaceScenario<T>(input: {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly operation: string;
  readonly request?: unknown;
  readonly unauthorizedActors: readonly SubmissionActor[];
  readonly authorizedActor: SubmissionActor;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
}): Promise<MixedActorRaceReport<T>> {
  let unauthorizedRejected = 0;
  let authorizedExecutions = 0;
  let authorizedReplays = 0;
  let authorizedInFlight = 0;
  let value: T | undefined;

  let releaseExecution!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseExecution = resolve;
  });

  const unauthTasks = input.unauthorizedActors.map(async (actor) => {
    const auth = authorizeSubmission(actor);
    if (!auth.ok) {
      unauthorizedRejected += 1;
      return;
    }
    await withIdempotency<T>(input.store, {
      key: input.key,
      operation: input.operation,
      request: input.request,
      run: input.run
    });
  });

  const authTasks = Array.from({ length: 2 }, async () => {
    const auth = authorizeSubmission(input.authorizedActor);
    if (!auth.ok) {
      unauthorizedRejected += 1;
      return;
    }
    const res = await withIdempotency<T>(input.store, {
      key: input.key,
      operation: input.operation,
      request: input.request,
      run: async () => {
        authorizedExecutions += 1;
        await gate;
        return input.run();
      }
    });
    if (res.ok) {
      if (res.value.replayed) authorizedReplays += 1;
      if (value === undefined) value = res.value.value;
    } else if (res.code === "idempotency_in_flight") {
      authorizedInFlight += 1;
    }
  });

  // Allow all callers (unauthorized + contending authorized) to interleave before releasing.
  await Promise.resolve();
  releaseExecution();

  await Promise.all([...unauthTasks, ...authTasks]);

  return {
    unauthorizedRejected,
    authorizedExecutions,
    authorizedReplays,
    authorizedInFlight,
    ...(value === undefined ? {} : { value })
  };
}

export interface CrossOperationConflictRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly primaryOperation: string;
  readonly conflictingOperation: string;
  readonly request?: unknown;
  readonly actor: SubmissionActor;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
  readonly conflictAttempts?: number;
}

export interface CrossOperationConflictReport<T> {
  readonly authorized: boolean;
  readonly executions: number;
  readonly conflicts: number;
  readonly failures: readonly string[];
  readonly value?: T;
}

/**
 * Races concurrent submissions that reuse the same idempotency key across
 * distinct operations with identical payloads. Proves cross-operation collisions
 * are rejected with `idempotency_key_conflict` while the primary executes once.
 * Complexity: O(C * P) time for C attempts and payload size P, O(C) space.
 */
export async function runCrossOperationConflictScenario<T>(
  input: CrossOperationConflictRequest<T>
): Promise<CrossOperationConflictReport<T>> {
  const auth = authorizeSubmission(input.actor);
  if (!auth.ok) {
    return {
      authorized: false,
      executions: 0,
      conflicts: 0,
      failures: [auth.code]
    };
  }

  const conflictAttempts = Math.max(1, Math.min(32, Math.floor(input.conflictAttempts ?? 3)));
  let executions = 0;
  let conflicts = 0;
  const failures: string[] = [];
  let value: T | undefined;

  let releasePrimary!: () => void;
  const gate = new Promise<void>((resolve) => {
    releasePrimary = resolve;
  });

  const primaryPromise = withIdempotency<T>(input.store, {
    key: input.key,
    operation: input.primaryOperation,
    request: input.request,
    run: async () => {
      executions += 1;
      await gate;
      return input.run();
    }
  });

  const conflictPromises = Array.from({ length: conflictAttempts }, () =>
    withIdempotency<T>(input.store, {
      key: input.key,
      operation: input.conflictingOperation,
      request: input.request,
      run: async () => {
        executions += 1;
        return input.run();
      }
    })
  );

  await Promise.resolve();
  releasePrimary();

  const [primaryOutcome, ...conflictOutcomes] = await Promise.all([
    primaryPromise,
    ...conflictPromises
  ]);

  if (primaryOutcome.ok) {
    value = primaryOutcome.value.value;
  } else {
    failures.push(primaryOutcome.code);
  }

  for (const outcome of conflictOutcomes) {
    if (!outcome.ok && outcome.code === "idempotency_key_conflict") {
      conflicts += 1;
    } else if (!outcome.ok) {
      failures.push(outcome.code);
    }
  }

  return {
    authorized: true,
    executions,
    conflicts,
    failures,
    ...(value === undefined ? {} : { value })
  };
}

export interface AbandonAndRetryRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly operation: string;
  readonly request?: unknown;
  readonly actor: SubmissionActor;
  readonly retryConcurrency?: number;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
}

export interface AbandonAndRetryReport<T> {
  readonly authorized: boolean;
  readonly abandoned: boolean;
  readonly retry: DuplicateSubmissionReport<T>;
  readonly recovered: boolean;
}

/**
 * Covers pre-commit rollback/recovery: when an in-flight claim fails before any
 * external side effect (e.g., Stellar sequence-number fetch failure or Soroban RPC
 * TRY_AGAIN_LATER preflight), `store.abandon(key)` audibly releases the claim so a
 * concurrent retry wave on the same key executes exactly once.
 */
export async function runAbandonAndRetryScenario<T>(
  input: AbandonAndRetryRequest<T>
): Promise<AbandonAndRetryReport<T>> {
  const auth = authorizeSubmission(input.actor);
  const attempts = boundedConcurrency(input.retryConcurrency);
  if (!auth.ok) {
    return {
      authorized: false,
      abandoned: false,
      retry: {
        authorized: false,
        attempts,
        executions: 0,
        replays: 0,
        inFlight: 0,
        conflicts: 0,
        failures: [auth.code]
      },
      recovered: false
    };
  }

  const claimed = input.store.begin<T>({
    key: input.key,
    operation: input.operation,
    request: input.request
  });
  const abandoned = claimed.ok && !claimed.value.replay && input.store.abandon(input.key).ok;

  const retry = await runDuplicateSubmissionScenario<T>({
    store: input.store,
    key: input.key,
    operation: input.operation,
    request: input.request,
    actor: input.actor,
    concurrency: attempts,
    run: input.run
  });

  return {
    authorized: true,
    abandoned,
    retry,
    recovered: abandoned && retry.executions === 1 && retry.failures.length === 0
  };
}

export interface ConcurrentExpiryRaceRequest<T> {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly freshKey: string;
  readonly operation: string;
  readonly request?: unknown;
  readonly actor: SubmissionActor;
  readonly advancePastExpiry: () => void;
  readonly expiredConcurrency?: number;
  readonly run: () => Result<T, string> | Promise<Result<T, string>>;
}

export interface ConcurrentExpiryRaceReport<T> {
  readonly authorized: boolean;
  readonly initialExecutions: number;
  readonly expiredRejections: number;
  readonly expiredExecutions: number;
  readonly recoveryExecutions: number;
  readonly recovered: boolean;
  readonly value?: T;
}

/**
 * Exercises concurrent late retries arriving after a key's TTL expires.
 * Verifies every late caller receives `idempotency_key_expired` with zero silent
 * re-executions, and that recovery on a fresh key executes exactly once.
 */
export async function runConcurrentExpiryRaceScenario<T>(
  input: ConcurrentExpiryRaceRequest<T>
): Promise<ConcurrentExpiryRaceReport<T>> {
  const auth = authorizeSubmission(input.actor);
  if (!auth.ok) {
    return {
      authorized: false,
      initialExecutions: 0,
      expiredRejections: 0,
      expiredExecutions: 0,
      recoveryExecutions: 0,
      recovered: false
    };
  }

  let initialExecutions = 0;
  let expiredExecutions = 0;
  let recoveryExecutions = 0;

  const initial = await withIdempotency<T>(input.store, {
    key: input.key,
    operation: input.operation,
    request: input.request,
    run: async () => {
      initialExecutions += 1;
      return input.run();
    }
  });
  if (!initial.ok) {
    return {
      authorized: true,
      initialExecutions,
      expiredRejections: 0,
      expiredExecutions: 0,
      recoveryExecutions: 0,
      recovered: false
    };
  }

  input.advancePastExpiry();

  const expiredWave = boundedConcurrency(input.expiredConcurrency);
  const expiredOutcomes = await Promise.all(
    Array.from({ length: expiredWave }, () =>
      withIdempotency<T>(input.store, {
        key: input.key,
        operation: input.operation,
        request: input.request,
        run: async () => {
          expiredExecutions += 1;
          return input.run();
        }
      })
    )
  );

  let expiredRejections = 0;
  for (const outcome of expiredOutcomes) {
    if (!outcome.ok && outcome.code === "idempotency_key_expired") {
      expiredRejections += 1;
    }
  }

  const recovery = await withIdempotency<T>(input.store, {
    key: input.freshKey,
    operation: input.operation,
    request: input.request,
    run: async () => {
      recoveryExecutions += 1;
      return input.run();
    }
  });

  return {
    authorized: true,
    initialExecutions,
    expiredRejections,
    expiredExecutions,
    recoveryExecutions,
    recovered:
      expiredRejections === expiredWave &&
      expiredExecutions === 0 &&
      recovery.ok &&
      recoveryExecutions === 1,
    ...(recovery.ok ? { value: recovery.value.value } : {})
  };
}
