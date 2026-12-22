/**
 * Rare-failure fixture generator (#448).
 *
 * Turns a seed into deterministic fault schedules for the
 * `FailureInjectionEngine` — the kind of failures that are too rare to hit by
 * chance: a fault on exactly the Nth attempt, a burst of consecutive faults,
 * and compound faults across two steps. Same seed => identical fixtures, so a
 * failing seed reproduces exactly. No rule uses `probability`, which would
 * re-introduce `Math.random()` at evaluation time.
 */

import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { sha256Hex } from "@/core/ledger/sha256";
import { err, ok, type Result } from "@/core/result/result";
import {
  FailureInjectionEngine,
  type FailureInjectionRule,
  type FaultConfig,
  type FaultType,
  type InjectedFailureRecord
} from "@/core/testing/failure-injection";

export const RARE_FAULT_TYPES: readonly FaultType[] = [
  "http_error",
  "network_timeout",
  "storage_fault",
  "step_interruption",
  "payload_corruption",
  "concurrency_conflict"
];

export type RareFailureKind = "nth_attempt" | "burst" | "compound";

export interface RareFailureFixture {
  readonly id: string;
  readonly seed: number;
  readonly kind: RareFailureKind;
  readonly rules: readonly FailureInjectionRule[];
}

export interface RareFailureOptions {
  readonly workflow: string;
  /** Steps faults may target; compound fixtures need at least two. */
  readonly steps: readonly string[];
  /** Highest attempt number an `nth_attempt` fault may land on (default 5). */
  readonly maxAttempt?: number;
  /** Longest consecutive burst (default 3). */
  readonly maxBurst?: number;
}

/** mulberry32: tiny, fast, deterministic 32-bit PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateRareFailureFixture(seed: number, options: RareFailureOptions): RareFailureFixture {
  if (options.steps.length === 0) throw new RangeError("at least one step is required");
  const rand = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));

  const kinds: RareFailureKind[] = options.steps.length > 1 ? ["nth_attempt", "burst", "compound"] : ["nth_attempt", "burst"];
  const kind = pick(kinds);
  const id = `rare-${kind}-${seed}`;
  const rule = (suffix: string, step: string, condition: FailureInjectionRule["condition"]): FailureInjectionRule => ({
    id: `${id}-${suffix}`,
    workflow: options.workflow,
    targetStep: step,
    faultType: pick(RARE_FAULT_TYPES),
    condition,
    enabled: true
  });

  let rules: FailureInjectionRule[];
  if (kind === "nth_attempt") {
    rules = [rule("a", pick(options.steps), { triggerAttempt: int(2, options.maxAttempt ?? 5) })];
  } else if (kind === "burst") {
    rules = [rule("a", pick(options.steps), { maxTriggers: int(2, options.maxBurst ?? 3) })];
  } else {
    const first = pick(options.steps);
    const second = pick(options.steps.filter((s) => s !== first));
    rules = [rule("a", first, { maxTriggers: 1 }), rule("b", second, { triggerAttempt: int(1, 2) })];
  }
  return { id, seed, kind, rules };
}

/** `count` fixtures from consecutive seeds starting at `baseSeed`. */
export function generateRareFailureCorpus(
  baseSeed: number,
  count: number,
  options: RareFailureOptions
): RareFailureFixture[] {
  return Array.from({ length: count }, (_, i) => generateRareFailureFixture(baseSeed + i, options));
}

/**
 * Installs every rule of a fixture, or none: if any registration is refused
 * (unauthorized caller, invalid rule) the rules already registered are
 * removed again so the engine is left exactly as it was.
 */
export function installRareFailureFixture(
  engine: FailureInjectionEngine,
  fixture: RareFailureFixture,
  auth: AuthContext
): Result<() => void, "permission_denied" | "invalid_rule"> {
  const installed: string[] = [];
  for (const r of fixture.rules) {
    const res = engine.registerRule({ ...r }, auth);
    if (!res.ok) {
      for (const ruleId of installed) engine.unregisterRule(ruleId, auth);
      return err(res.code);
    }
    installed.push(r.id);
  }
  return ok(() => {
    for (const ruleId of installed) engine.unregisterRule(ruleId, auth);
  });
}

export type AdvancedRareFailureKind =
  | RareFailureKind
  | "oscillating"
  | "late_stage_corruption"
  | "cascading_retry_storm";

export interface AdvancedRareFailureFixture {
  readonly id: string;
  readonly seed: number;
  readonly kind: AdvancedRareFailureKind;
  readonly rules: readonly FailureInjectionRule[];
}

export interface RareFailureFixtureEnvelope {
  readonly schemaVersion: 1;
  readonly fixture: AdvancedRareFailureFixture;
  readonly checksum: string;
}

export type RareFailureCodecError =
  | "permission_denied"
  | "invalid_fixture_format"
  | "invalid_fixture_checksum";

export interface RareFailureReplayReport {
  readonly fixtureId: string;
  readonly kind: AdvancedRareFailureKind;
  readonly attempts: number;
  readonly failures: number;
  readonly recovered: boolean;
  readonly injectedHistory: readonly InjectedFailureRecord[];
}

function buildFaultConfig(faultType: FaultType, rand: () => number): FaultConfig {
  const httpStatuses = [429, 502, 503, 504] as const;
  switch (faultType) {
    case "http_error":
      return {
        status: httpStatuses[Math.floor(rand() * httpStatuses.length)],
        message: "deterministic_upstream_http_error"
      };
    case "network_timeout":
      return {
        delayMs: 250 + Math.floor(rand() * 1250),
        message: "deterministic_network_timeout"
      };
    case "storage_fault":
      return { message: "deterministic_storage_write_fault" };
    case "step_interruption":
      return { message: "deterministic_step_interrupted" };
    case "payload_corruption":
      return { message: "deterministic_checksum_mismatch" };
    case "concurrency_conflict":
      return { message: "deterministic_optimistic_lock_conflict" };
  }
}

function validateAdvancedOptions(options: RareFailureOptions): void {
  if (typeof options.workflow !== "string" || options.workflow.trim() === "") {
    throw new RangeError("workflow must be a non-empty string");
  }
  if (!Array.isArray(options.steps) || options.steps.length === 0) {
    throw new RangeError("at least one step is required");
  }
  if (options.steps.some((step) => typeof step !== "string" || step.trim() === "")) {
    throw new RangeError("every step must be a non-empty string");
  }
  if (options.maxAttempt !== undefined && (!Number.isInteger(options.maxAttempt) || options.maxAttempt < 2)) {
    throw new RangeError("maxAttempt must be an integer >= 2");
  }
  if (options.maxBurst !== undefined && (!Number.isInteger(options.maxBurst) || options.maxBurst < 1)) {
    throw new RangeError("maxBurst must be an integer >= 1");
  }
}

/**
 * Generates deterministic rare-failure schedules including oscillating/flapping
 * faults, late-stage corruption, and multi-step cascading retry storms.
 */
export function generateAdvancedRareFailureFixture(
  seed: number,
  options: RareFailureOptions
): AdvancedRareFailureFixture {
  if (!Number.isInteger(seed)) throw new RangeError("seed must be an integer");
  validateAdvancedOptions(options);

  const rand = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));

  const kinds: AdvancedRareFailureKind[] =
    options.steps.length > 1
      ? ["nth_attempt", "burst", "compound", "oscillating", "late_stage_corruption", "cascading_retry_storm"]
      : ["nth_attempt", "burst", "oscillating", "late_stage_corruption"];

  const kind = pick(kinds);
  const id = `rare-adv-${kind}-${seed}`;
  const makeRule = (
    suffix: string,
    step: string,
    faultType: FaultType,
    condition: FailureInjectionRule["condition"]
  ): FailureInjectionRule => ({
    id: `${id}-${suffix}`,
    workflow: options.workflow,
    targetStep: step,
    faultType,
    faultConfig: buildFaultConfig(faultType, rand),
    condition,
    enabled: true
  });

  let rules: FailureInjectionRule[];
  if (kind === "nth_attempt") {
    rules = [
      makeRule("a", pick(options.steps), pick(RARE_FAULT_TYPES), {
        triggerAttempt: int(2, options.maxAttempt ?? 5)
      })
    ];
  } else if (kind === "burst") {
    rules = [
      makeRule("a", pick(options.steps), pick(RARE_FAULT_TYPES), {
        maxTriggers: int(1, options.maxBurst ?? 3)
      })
    ];
  } else if (kind === "compound") {
    const first = pick(options.steps);
    const second = pick(options.steps.filter((s) => s !== first));
    rules = [
      makeRule("a", first, pick(RARE_FAULT_TYPES), { maxTriggers: 1 }),
      makeRule("b", second, pick(RARE_FAULT_TYPES), { triggerAttempt: int(1, 2) })
    ];
  } else if (kind === "oscillating") {
    const step = pick(options.steps);
    const fault = pick(RARE_FAULT_TYPES);
    rules = [
      makeRule("a", step, fault, { triggerAttempt: 2 }),
      makeRule("b", step, fault, { triggerAttempt: 4 })
    ];
  } else if (kind === "late_stage_corruption") {
    const terminalStep = options.steps[options.steps.length - 1];
    const lateFault = pick(["payload_corruption", "storage_fault"] as const);
    rules = [makeRule("a", terminalStep, lateFault, { triggerAttempt: 1 })];
  } else {
    const first = options.steps[0];
    const second = options.steps[options.steps.length - 1] === first ? options.steps[1] : options.steps[options.steps.length - 1];
    rules = [
      makeRule("a", first, "concurrency_conflict", { triggerAttempt: 1 }),
      makeRule("b", second, pick(["storage_fault", "network_timeout"] as const), { triggerAttempt: 1 })
    ];
  }

  return { id, seed, kind, rules };
}

/** Generates `count` deterministic advanced rare-failure fixtures starting at `baseSeed`. */
export function generateAdvancedRareFailureCorpus(
  baseSeed: number,
  count: number,
  options: RareFailureOptions
): AdvancedRareFailureFixture[] {
  if (!Number.isInteger(baseSeed)) throw new RangeError("baseSeed must be an integer");
  if (!Number.isInteger(count) || count < 0) throw new RangeError("count must be a non-negative integer");
  validateAdvancedOptions(options);
  return Array.from({ length: count }, (_, i) => generateAdvancedRareFailureFixture(baseSeed + i, options));
}

/**
 * Atomically installs a corpus of rare-failure fixtures into `engine`.
 * If any fixture fails authorization or validation, every already-installed rule
 * is rolled back before returning.
 */
export function installRareFailureCorpus(
  engine: FailureInjectionEngine,
  fixtures: readonly (RareFailureFixture | AdvancedRareFailureFixture)[],
  auth: AuthContext
): Result<() => void, "permission_denied" | "invalid_rule"> {
  const uninstallers: Array<() => void> = [];
  for (const fixture of fixtures) {
    const res = installRareFailureFixture(engine, fixture as RareFailureFixture, auth);
    if (!res.ok) {
      for (let i = uninstallers.length - 1; i >= 0; i--) {
        uninstallers[i]();
      }
      return err(res.code);
    }
    uninstallers.push(res.value);
  }
  return ok(() => {
    for (let i = uninstallers.length - 1; i >= 0; i--) {
      uninstallers[i]();
    }
  });
}

function canManageRareFixtures(auth: AuthContext): boolean {
  return (
    auth.role === "maintainer" ||
    hasPermission(auth.role, "admin:recovery") ||
    hasPermission(auth.role, "admin:config")
  );
}

/**
 * Exports a rare-failure fixture with a deterministic SHA-256 integrity checksum
 * so failing CI seeds can be archived and replayed without drift.
 */
export function exportRareFailureFixture(
  fixture: RareFailureFixture | AdvancedRareFailureFixture,
  auth: AuthContext
): Result<string, "permission_denied"> {
  if (!canManageRareFixtures(auth)) {
    return err("permission_denied");
  }
  const normalized: AdvancedRareFailureFixture = {
    id: fixture.id,
    seed: fixture.seed,
    kind: fixture.kind,
    rules: fixture.rules
  };
  const checksum = sha256Hex(JSON.stringify(normalized));
  const envelope: RareFailureFixtureEnvelope = {
    schemaVersion: 1,
    fixture: normalized,
    checksum
  };
  return ok(JSON.stringify(envelope));
}

/**
 * Imports and checksum-verifies an exported rare-failure fixture envelope.
 */
export function importRareFailureFixture(
  serialized: string
): Result<AdvancedRareFailureFixture, Exclude<RareFailureCodecError, "permission_denied">> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return err("invalid_fixture_format");
  }
  if (typeof parsed !== "object" || parsed === null) {
    return err("invalid_fixture_format");
  }
  const env = parsed as Partial<RareFailureFixtureEnvelope>;
  if (
    env.schemaVersion !== 1 ||
    typeof env.checksum !== "string" ||
    typeof env.fixture !== "object" ||
    env.fixture === null ||
    typeof env.fixture.id !== "string" ||
    !Array.isArray(env.fixture.rules)
  ) {
    return err("invalid_fixture_format");
  }
  const expectedChecksum = sha256Hex(JSON.stringify(env.fixture));
  if (expectedChecksum !== env.checksum) {
    return err("invalid_fixture_checksum");
  }
  return ok(env.fixture);
}

/**
 * Executes an isolated deterministic replay of `fixture` against `stepRunner`,
 * automatically cleaning up injected rules afterwards.
 */
export async function replayRareFailureFixture(
  fixture: RareFailureFixture | AdvancedRareFailureFixture,
  auth: AuthContext,
  stepRunner: (engine: FailureInjectionEngine, step: string, attempt: number) => Promise<void>,
  options: { readonly steps: readonly string[]; readonly maxAttempts?: number }
): Promise<Result<RareFailureReplayReport, "permission_denied" | "invalid_rule">> {
  if (!canManageRareFixtures(auth)) {
    return err("permission_denied");
  }
  const engine = new FailureInjectionEngine();
  const installed = installRareFailureFixture(engine, fixture as RareFailureFixture, auth);
  if (!installed.ok) {
    return err(installed.code);
  }

  const maxAttempts = Math.max(1, options.maxAttempts ?? 6);
  let attempts = 0;
  let failures = 0;
  let recovered = false;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      let attemptFailed = false;
      for (const step of options.steps) {
        try {
          await stepRunner(engine, step, attempt);
        } catch {
          failures += 1;
          attemptFailed = true;
          break;
        }
      }
      if (!attemptFailed) {
        recovered = true;
        break;
      }
    }
    return ok({
      fixtureId: fixture.id,
      kind: fixture.kind,
      attempts,
      failures,
      recovered,
      injectedHistory: engine.getHistory()
    });
  } finally {
    installed.value();
  }
}
