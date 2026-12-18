/**
 * Feature-Flag Rollout Guard with Automatic Rollback Verification (#223).
 *
 * Provides safe scoping, active health monitoring, automated kill-switch
 * tripping, and post-rollback state verification for high-risk protocol changes
 * and experimental feature slices.
 *
 * Guarantees:
 * 1. Risky features are strictly scoped by percentage, network, and risk tier.
 * 2. Anomaly/error thresholds automatically trigger instantaneous rollback.
 * 3. Automatic rollback verification runs immediately to ensure no orphaned,
 *    inconsistent, or corrupt state is left behind.
 * 4. Actionable audit trail and telemetry events emitted for every guard action.
 */

import { recordAudit } from "@/core/audit/audit";
import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { err, ok, type Result } from "@/core/result/result";
import {
  clearEmergencyDisable,
  clearGlobalEmergencyKillSwitch,
  configureRollout,
  getEmergencyDisableRecord,
  getGlobalEmergencyKillSwitchRecord,
  getRolloutStatus,
  isEmergencyDisabled,
  isFeatureEnabled,
  resetCircuitBreaker,
  triggerEmergencyDisable,
  triggerGlobalEmergencyKillSwitch,
  type EmergencyDisableRecord,
  type FeatureFlag,
  type RolloutConfig,
  type RolloutContext
} from "@/core/feature-flags/flags";
import { emitTelemetry, newCorrelationId } from "@/core/telemetry/telemetry";

export type RiskTier = "low" | "medium" | "high" | "critical";

export interface RolloutGuardScope {
  readonly flag: FeatureFlag;
  readonly riskTier: RiskTier;
  readonly percentage: number;
  readonly allowedNetworks?: readonly ("testnet" | "mainnet")[];
  readonly allowlist?: readonly string[];
  readonly blocklist?: readonly string[];
  readonly errorThresholdPercent?: number; // default: 20%
  readonly maxConsecutiveFailures?: number; // default: 3 for high/critical, 5 for medium
  readonly minSamples?: number; // default: 5
  /**
   * Optional bounded sliding-window size (O(1) time per record, O(W) bytes).
   * Prevents historical successes from diluting sudden error spikes.
   */
  readonly windowSize?: number;
}

export interface StateConsistencyCheck<T = unknown> {
  readonly name: string;
  readonly description: string;
  readonly check: (state: T) => { valid: boolean; violation?: string };
  readonly remediate?: (state: T) => { remediated: boolean; details?: string };
}

export interface RolloutGuardOptions<T = unknown> {
  readonly stateProvider?: () => T;
  readonly consistencyChecks?: readonly StateConsistencyCheck<T>[];
  readonly onRollback?: (report: RollbackVerificationReport) => void;
  readonly now?: () => Date;
}

export interface RollbackVerificationReport {
  readonly guardId: string;
  readonly flag: FeatureFlag;
  readonly rollbackTriggered: boolean;
  readonly triggerReason: string;
  readonly triggeredBy: string;
  readonly triggeredAt: string;
  readonly postRollbackFlagDisabled: boolean;
  readonly stateConsistent: boolean;
  readonly violations: readonly string[];
  readonly remediationsApplied: readonly string[];
  readonly correlationId: string;
}

export interface GuardMetrics {
  readonly successes: number;
  readonly failures: number;
  readonly consecutiveFailures: number;
  readonly total: number;
  readonly errorRatePercent: number;
}

export class RolloutGuard<T = unknown> {
  public readonly id: string;
  public readonly scope: RolloutGuardScope;
  private readonly options: RolloutGuardOptions<T>;
  private successes = 0;
  private failures = 0;
  private consecutiveFailures = 0;
  private tripped = false;
  private lastReport: RollbackVerificationReport | null = null;
  // Fixed-capacity ring buffer (1 byte/sample): O(1) update, O(W) bounded space.
  private readonly windowBuffer: Uint8Array | null;
  private windowCursor = 0;
  private windowCount = 0;
  private windowFailures = 0;

  constructor(scope: RolloutGuardScope, options?: RolloutGuardOptions<T>) {
    const effectiveMinSamples = scope.minSamples ?? 5;
    if (
      scope.windowSize !== undefined &&
      (!Number.isSafeInteger(scope.windowSize) || scope.windowSize < 1)
    ) {
      throw new RangeError(`windowSize must be a positive safe integer, received ${scope.windowSize}`);
    }
    if (scope.windowSize !== undefined && scope.windowSize < effectiveMinSamples) {
      throw new RangeError(
        `windowSize (${scope.windowSize}) must be >= minSamples (${effectiveMinSamples})`
      );
    }
    this.id = `guard-${scope.flag}-${Date.now()}`;
    this.scope = {
      errorThresholdPercent: 20,
      minSamples: 5,
      maxConsecutiveFailures: scope.riskTier === "critical" || scope.riskTier === "high" ? 3 : 5,
      ...scope
    };
    this.options = options ?? {};
    this.windowBuffer = scope.windowSize !== undefined ? new Uint8Array(scope.windowSize) : null;

    // Apply baseline rollout configuration
    const rolloutCfg: RolloutConfig = {
      percentage: this.scope.percentage,
      allowedNetworks: this.scope.allowedNetworks,
      allowlist: this.scope.allowlist,
      blocklist: this.scope.blocklist,
      errorThresholdPercent: this.scope.errorThresholdPercent,
      minErrorSamples: this.scope.minSamples
    };
    configureRollout(this.scope.flag, rolloutCfg);
  }

  private pushWindowSample(failed: 0 | 1): void {
    if (!this.windowBuffer) return;
    if (this.windowCount === this.windowBuffer.length) {
      this.windowFailures -= this.windowBuffer[this.windowCursor];
    } else {
      this.windowCount += 1;
    }
    this.windowBuffer[this.windowCursor] = failed;
    this.windowFailures += failed;
    this.windowCursor = (this.windowCursor + 1) % this.windowBuffer.length;
  }

  private activeErrorRate(): { total: number; errorRate: number } {
    if (this.windowBuffer) {
      const total = this.windowCount;
      return { total, errorRate: total > 0 ? (this.windowFailures / total) * 100 : 0 };
    }
    const total = this.successes + this.failures;
    return { total, errorRate: total > 0 ? (this.failures / total) * 100 : 0 };
  }

  /**
   * Evaluates if the guarded feature flag is active for the context.
   */
  public isEnabled(context?: RolloutContext): boolean {
    if (this.tripped) return false;
    return isFeatureEnabled(this.scope.flag, context);
  }

  /**
   * Records a successful operation under this guarded rollout in O(1) time.
   */
  public recordSuccess(): void {
    if (this.tripped) return;
    this.successes += 1;
    this.consecutiveFailures = 0;
    this.pushWindowSample(0);
  }

  /**
   * Records an operational failure in O(1) time. If failure thresholds or consecutive
   * failure limits are breached, automatically triggers rollback & verification.
   */
  public recordFailure(reason = "Operational failure"): RollbackVerificationReport | null {
    if (this.tripped) return this.lastReport;

    this.failures += 1;
    this.consecutiveFailures += 1;
    this.pushWindowSample(1);

    const { total, errorRate } = this.activeErrorRate();

    const breachedConsecutive = this.consecutiveFailures >= (this.scope.maxConsecutiveFailures ?? 3);
    const breachedRate = total >= (this.scope.minSamples ?? 5) && errorRate >= (this.scope.errorThresholdPercent ?? 20);

    if (breachedConsecutive || breachedRate) {
      const triggerReason = breachedConsecutive
        ? `Consecutive failures threshold (${this.consecutiveFailures}) breached: ${reason}`
        : `Error rate threshold (${errorRate.toFixed(1)}%) breached: ${reason}`;

      return this.executeRollback(triggerReason, "automated_rollout_guard");
    }

    return null;
  }

  /**
   * Manually triggers immediate rollback and post-rollback verification.
   */
  public manualRollback(reason: string, actor = "maintainer"): RollbackVerificationReport {
    return this.executeRollback(reason, actor);
  }

  /**
   * Core rollback execution and state verification engine.
   */
  private executeRollback(reason: string, actor: string): RollbackVerificationReport {
    this.tripped = true;
    const now = (this.options.now ? this.options.now() : new Date()).toISOString();
    const correlationId = newCorrelationId();

    // 1. Immediately kill-switch the flag
    triggerEmergencyDisable(this.scope.flag, {
      reason,
      actor,
      now: new Date(now)
    });

    // 2. Run exception-safe post-rollback state verification and re-verify remediations
    const violations: string[] = [];
    const remediations: string[] = [];

    let state: T | undefined;
    if (this.options.stateProvider) {
      try {
        state = this.options.stateProvider();
      } catch (error) {
        const message = error instanceof Error ? error.message : "stateProvider_failed";
        violations.push(`stateProvider: ${message}`);
      }
    }

    if (state !== undefined && this.options.consistencyChecks) {
      for (const check of this.options.consistencyChecks) {
        try {
          const result = check.check(state);
          if (!result.valid) {
            violations.push(`${check.name}: ${result.violation ?? "Invariant violated"}`);
            if (check.remediate) {
              const remResult = check.remediate(state);
              if (remResult.remediated) {
                const postCheck = check.check(state);
                if (postCheck.valid) {
                  remediations.push(`${check.name}: ${remResult.details ?? "Remediated successfully"}`);
                }
              }
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "check_threw";
          violations.push(`${check.name}: ${message}`);
        }
      }
    }

    // Flag must evaluate to false after rollback
    const postRollbackDisabled = !isFeatureEnabled(this.scope.flag);

    const report: RollbackVerificationReport = {
      guardId: this.id,
      flag: this.scope.flag,
      rollbackTriggered: true,
      triggerReason: reason,
      triggeredBy: actor,
      triggeredAt: now,
      postRollbackFlagDisabled: postRollbackDisabled,
      stateConsistent: violations.length === remediations.length,
      violations,
      remediationsApplied: remediations,
      correlationId
    };

    this.lastReport = report;

    // 3. Emit structured telemetry
    emitTelemetry({
      op: "rollout_guard.rollback",
      actorType: actor === "automated_rollout_guard" ? "system" : "maintainer",
      result: report.stateConsistent ? "success" : "failure",
      latencyMs: 1,
      correlationId,
      timestamp: now,
      errorCode: report.stateConsistent ? undefined : "inconsistent_state_post_rollback"
    });

    // 4. Record audit trail
    recordAudit({
      action: "emergency_disable",
      actor: { kind: actor === "automated_rollout_guard" ? "system" : "maintainer", id: actor },
      resourceType: "feature_flag",
      resourceId: this.scope.flag,
      details: {
        guardId: this.id,
        reason,
        violationsCount: violations.length,
        remediationsCount: remediations.length,
        stateConsistent: report.stateConsistent
      }
    });

    if (this.options.onRollback) {
      this.options.onRollback(report);
    }

    return report;
  }

  /**
   * Returns current health metrics for this guarded rollout.
   */
  public getMetrics(): GuardMetrics {
    const total = this.successes + this.failures;
    const { errorRate } = this.activeErrorRate();
    return {
      successes: this.successes,
      failures: this.failures,
      consecutiveFailures: this.consecutiveFailures,
      total,
      errorRatePercent: errorRate
    };
  }

  /**
   * Returns whether this guard has been tripped.
   */
  public isTripped(): boolean {
    return this.tripped;
  }

  /**
   * Retrieves the most recent rollback verification report, if any.
   */
  public getLastRollbackReport(): RollbackVerificationReport | null {
    return this.lastReport;
  }

  /**
   * Executes `fn` only when the rollout guard allows `context`.
   * Automatically records success/failure and trips rollback if thresholds breach.
   */
  public async execute<R, E extends string = string>(
    context: RolloutContext | undefined,
    fn: () => Result<R, E> | Promise<Result<R, E>>
  ): Promise<Result<R, E | "rollout_disabled" | "rollout_execution_failed">> {
    if (!this.isEnabled(context)) {
      return err("rollout_disabled");
    }
    try {
      const outcome = await fn();
      if (outcome.ok) {
        this.recordSuccess();
      } else {
        this.recordFailure(`operation_failed:${outcome.code}`);
      }
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unexpected_error";
      this.recordFailure(message);
      return err("rollout_execution_failed", message);
    }
  }

  /**
   * Bounded retry wrapper around `execute`: retries retryable failures up to
   * `maxAttempts` (clamped 1..10) and short-circuits immediately if the guard
   * trips or an emergency kill switch activates between attempts.
   */
  public async executeWithRetry<R, E extends string = string>(
    context: RolloutContext | undefined,
    fn: (attempt: number) => Result<R, E> | Promise<Result<R, E>>,
    options: {
      readonly maxAttempts?: number;
      readonly isRetryable?: (code: E | "rollout_execution_failed") => boolean;
    } = {}
  ): Promise<Result<R, E | "rollout_disabled" | "rollout_execution_failed">> {
    const maxAttempts = Math.max(1, Math.min(10, Math.floor(options.maxAttempts ?? 2)));
    const isRetryable = options.isRetryable ?? (() => true);
    let lastOutcome: Result<R, E | "rollout_disabled" | "rollout_execution_failed"> = err("rollout_disabled");

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!this.isEnabled(context)) {
        return err("rollout_disabled");
      }
      lastOutcome = await this.execute(context, () => fn(attempt));
      if (lastOutcome.ok) return lastOutcome;
      if (lastOutcome.code === "rollout_disabled") return lastOutcome;
      if (this.tripped || !isRetryable(lastOutcome.code)) return lastOutcome;
    }

    return lastOutcome;
  }

  /**
   * Authorized recovery path after a guard trip: verifies consistency checks pass
   * before clearing the kill switch, resetting the circuit breaker, and re-arming metrics.
   */
  public resetAfterRecovery(
    auth: AuthContext,
    reason: string
  ): Result<boolean, "permission_denied" | "reason_required" | "recovery_inconsistent"> {
    if (!canOperateKillSwitch(auth)) {
      auditKillSwitch(this.scope.flag, auth, "clear", "denied", reason, "permission_denied");
      return err("permission_denied");
    }
    const trimmed = reason?.trim();
    if (!trimmed) return err("reason_required");

    const state = this.options.stateProvider ? this.options.stateProvider() : undefined;
    if (state !== undefined && this.options.consistencyChecks) {
      for (const check of this.options.consistencyChecks) {
        const res = check.check(state);
        if (!res.valid) {
          auditKillSwitch(this.scope.flag, auth, "clear", "denied", trimmed, "recovery_inconsistent");
          return err("recovery_inconsistent", `${check.name}: ${res.violation ?? "invariant failed"}`);
        }
      }
    }

    const wasTripped = this.tripped;
    this.tripped = false;
    this.successes = 0;
    this.failures = 0;
    this.consecutiveFailures = 0;
    this.windowCursor = 0;
    this.windowCount = 0;
    this.windowFailures = 0;
    if (this.windowBuffer) this.windowBuffer.fill(0);
    clearEmergencyDisable(this.scope.flag);
    resetCircuitBreaker(this.scope.flag);
    auditKillSwitch(this.scope.flag, auth, "clear", "allowed", trimmed);
    return ok(wasTripped);
  }
}

/**
 * Factory helper for instantiating a RolloutGuard.
 */
export function createRolloutGuard<T = unknown>(
  scope: RolloutGuardScope,
  options?: RolloutGuardOptions<T>
): RolloutGuard<T> {
  return new RolloutGuard<T>(scope, options);
}

// ---------------------------------------------------------------------------
// Authorized emergency disablement (#458)
//
// `triggerEmergencyDisable` / `clearEmergencyDisable` stay as unguarded
// in-process primitives (used by the automated guard above). Operator-facing
// paths go through these wrappers, which add authorization, a mandatory
// reason, idempotent retries and an audit record for every attempt.
// ---------------------------------------------------------------------------

export type EmergencyDisableError = "permission_denied" | "reason_required";

export interface EmergencyDisableOutcome {
  readonly record: EmergencyDisableRecord;
  /** True when the flag was already disabled; the original record is kept. */
  readonly alreadyActive: boolean;
}

function canOperateKillSwitch(auth: AuthContext): boolean {
  return hasPermission(auth.role, "admin:config") || hasPermission(auth.role, "admin:recovery");
}

function auditKillSwitch(
  flag: FeatureFlag,
  auth: AuthContext,
  op: "disable" | "clear",
  outcome: "allowed" | "denied",
  reason?: string,
  errorCode?: string
): void {
  recordAudit({
    action: "admin.config_changed",
    actor: { kind: auth.role === "maintainer" ? "maintainer" : "system", id: auth.userId ?? auth.role },
    scope: "maintainer",
    target: { kind: "feature_flag", id: flag },
    reason: reason ?? `emergency_${op}`,
    outcome,
    errorCode,
    after: { op, flag }
  });
}

/**
 * Disables `flag` immediately on behalf of an operator. Retrying an already
 * active disable is a no-op that returns the original record, so a retried
 * request never rewrites who triggered it or when.
 */
export function authorizedEmergencyDisable(
  flag: FeatureFlag,
  auth: AuthContext,
  options: { reason: string; now?: number | Date }
): Result<EmergencyDisableOutcome, EmergencyDisableError> {
  if (!canOperateKillSwitch(auth)) {
    auditKillSwitch(flag, auth, "disable", "denied", options.reason, "permission_denied");
    return err("permission_denied");
  }
  const reason = options.reason?.trim();
  if (!reason) return err("reason_required");

  const existing = getEmergencyDisableRecord(flag);
  if (existing) return ok({ record: existing, alreadyActive: true });

  triggerEmergencyDisable(flag, { reason, actor: auth.userId ?? auth.role, now: options.now });
  auditKillSwitch(flag, auth, "disable", "allowed", reason);
  return ok({ record: getEmergencyDisableRecord(flag)!, alreadyActive: false });
}

/**
 * Re-enables `flag` after an emergency disable (the rollback of a rollback).
 * Clearing a flag that is not disabled succeeds and reports `false`.
 */
export function authorizedClearEmergencyDisable(
  flag: FeatureFlag,
  auth: AuthContext
): Result<boolean, "permission_denied"> {
  if (!canOperateKillSwitch(auth)) {
    auditKillSwitch(flag, auth, "clear", "denied", undefined, "permission_denied");
    return err("permission_denied");
  }
  const wasActive = getEmergencyDisableRecord(flag) !== null;
  if (wasActive) {
    clearEmergencyDisable(flag);
    auditKillSwitch(flag, auth, "clear", "allowed");
  }
  return ok(wasActive);
}

export type RolloutConfigError = "permission_denied" | "invalid_rollout_config";

export interface AuthorizedRolloutConfigOutcome {
  readonly flag: FeatureFlag;
  readonly previousConfig: RolloutConfig | null;
  readonly appliedConfig: RolloutConfig;
}

export interface AuthorizedRolloutConfigOptions {
  /** Maximum allowed single-step percentage increase (ramp-downs are always allowed). */
  readonly maxStepPercent?: number;
  /** When true, refuses ramping percentage up while the flag is emergency-disabled or breaker-tripped. */
  readonly enforceActiveGuardrails?: boolean;
}

function validateRolloutConfig(config: RolloutConfig): string[] {
  const issues: string[] = [];
  if (config.percentage !== undefined) {
    if (typeof config.percentage !== "number" || !Number.isFinite(config.percentage) || config.percentage < 0 || config.percentage > 100) {
      issues.push("percentage must be a finite number between 0 and 100");
    }
  }
  if (config.errorThresholdPercent !== undefined) {
    if (
      typeof config.errorThresholdPercent !== "number" ||
      !Number.isFinite(config.errorThresholdPercent) ||
      config.errorThresholdPercent <= 0 ||
      config.errorThresholdPercent > 100
    ) {
      issues.push("errorThresholdPercent must be a finite number in (0, 100]");
    }
  }
  if (config.minErrorSamples !== undefined) {
    if (!Number.isInteger(config.minErrorSamples) || config.minErrorSamples < 1) {
      issues.push("minErrorSamples must be a positive integer");
    }
  }
  if (config.allowedNetworks !== undefined) {
    for (const net of config.allowedNetworks) {
      if (net !== "testnet" && net !== "mainnet") {
        issues.push(`unsupported network "${String(net)}"`);
      }
    }
  }
  if (config.allowlist) {
    for (const id of config.allowlist) {
      if (typeof id !== "string" || id.trim().length === 0) {
        issues.push("allowlist entries must be non-empty strings");
        break;
      }
    }
  }
  if (config.blocklist) {
    for (const id of config.blocklist) {
      if (typeof id !== "string" || id.trim().length === 0) {
        issues.push("blocklist entries must be non-empty strings");
        break;
      }
    }
  }
  if (config.allowlist && config.blocklist) {
    const blocked = new Set(config.blocklist.map((id) => id.trim()));
    for (const id of config.allowlist) {
      const normalized = id.trim();
      if (normalized && blocked.has(normalized)) {
        issues.push(`subject "${normalized}" cannot appear in both allowlist and blocklist`);
      }
    }
  }
  return issues;
}

/**
 * Validates and applies a rollout configuration on behalf of an authorized operator,
 * returning the previous configuration for rollback.
 */
export function authorizedConfigureRollout(
  flag: FeatureFlag,
  auth: AuthContext,
  config: RolloutConfig,
  options?: AuthorizedRolloutConfigOptions
): Result<AuthorizedRolloutConfigOutcome, RolloutConfigError, readonly string[]> {
  if (!hasPermission(auth.role, "admin:config")) {
    auditKillSwitch(flag, auth, "disable", "denied", "configure_rollout", "permission_denied");
    return err("permission_denied");
  }
  const issues = validateRolloutConfig(config);
  const status = getRolloutStatus(flag);
  const previousConfig = status.config;

  if (options?.maxStepPercent !== undefined) {
    if (!Number.isFinite(options.maxStepPercent) || options.maxStepPercent <= 0 || options.maxStepPercent > 100) {
      issues.push("maxStepPercent must be a finite number in (0, 100]");
    } else if (config.percentage !== undefined) {
      const prevPct = previousConfig?.percentage ?? 0;
      const delta = config.percentage - prevPct;
      if (delta > options.maxStepPercent) {
        issues.push(`percentage increase (${delta}%) exceeds maxStepPercent (${options.maxStepPercent}%)`);
      }
    }
  }

  if (
    options?.enforceActiveGuardrails &&
    (status.emergencyDisabled || status.circuitBreakerTripped) &&
    config.percentage !== undefined &&
    config.percentage > (previousConfig?.percentage ?? 0)
  ) {
    issues.push("cannot ramp percentage upward while emergency kill switch or circuit breaker is active");
  }

  if (issues.length > 0) {
    return err("invalid_rollout_config", issues);
  }
  const appliedConfig: RolloutConfig = { ...config };
  configureRollout(flag, appliedConfig);
  recordAudit({
    action: "admin.config_changed",
    actor: { kind: auth.role === "maintainer" ? "maintainer" : "system", id: auth.userId ?? auth.role },
    scope: "maintainer",
    target: { kind: "feature_flag", id: flag },
    outcome: "allowed",
    before: previousConfig ?? undefined,
    after: appliedConfig as Record<string, unknown>
  });
  return ok({ flag, previousConfig, appliedConfig });
}

/**
 * Authorized global kill-switch toggle with mandatory reason on enable,
 * idempotent retries (preserving the original active record), and audit logging.
 */
export function authorizedGlobalKillSwitch(
  auth: AuthContext,
  enable: boolean,
  options: { readonly reason?: string } = {}
): Result<{ readonly active: boolean }, EmergencyDisableError> {
  if (!canOperateKillSwitch(auth)) {
    auditKillSwitch("*", auth, enable ? "disable" : "clear", "denied", options.reason, "permission_denied");
    return err("permission_denied");
  }
  if (enable) {
    const reason = options.reason?.trim();
    if (!reason) return err("reason_required");
    if (!getGlobalEmergencyKillSwitchRecord()) {
      triggerGlobalEmergencyKillSwitch({ reason, actor: auth.userId ?? auth.role });
      auditKillSwitch("*", auth, "disable", "allowed", reason);
    }
    return ok({ active: true });
  }
  clearGlobalEmergencyKillSwitch();
  auditKillSwitch("*", auth, "clear", "allowed", options.reason);
  return ok({ active: false });
}
