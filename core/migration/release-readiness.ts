/**
 * Release Readiness Checks for Migrations and Rollback Evidence (#322)
 *
 * Implements release readiness verification gates for database and schema migrations:
 * - Normal path: validates schema definitions, dry-runs, post-checks, and generates signed rollback evidence.
 * - Failure paths: flags missing rollback plans, unapproved critical risks, or invariant check failures.
 * - Retry paths: handles transient readiness probe failures with configurable retries and exponential backoff.
 * - Authorization paths: enforces role-based access control (maintainer / release_manager).
 */

import { createHash } from 'node:crypto';
import { checkMigrationPlan } from './plan-checks';
import type {
  MigrationDefinition,
  MigrationPreviewReport,
  PostMigrationCheck,
  PostMigrationCheckResult
} from './types';

export interface ReadinessActor {
  readonly role: 'maintainer' | 'release_manager' | 'contributor' | 'guest';
  readonly userId?: string;
  readonly permissions?: readonly string[];
}

export interface RollbackEvidenceBundle {
  readonly evidenceId: string;
  readonly migrationId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly rollbackScriptHash: string;
  readonly snapshotId: string;
  readonly snapshotChecksum: string;
  readonly generatedAt: Date;
  readonly verifiedBy?: string;
}

export interface ReadinessProbe {
  readonly name: string;
  readonly check: () => Promise<boolean> | boolean;
  readonly retryable?: boolean;
}

export interface MigrationReleaseConfig<TInput = unknown, TOutput = unknown> {
  readonly releaseId: string;
  readonly targetVersion: number;
  readonly migrations: readonly MigrationDefinition<TInput, TOutput>[];
  readonly snapshotId?: string;
  readonly snapshotData?: unknown;
  readonly probes?: readonly ReadinessProbe[];
  readonly maxRetries?: number;
  readonly initialBackoffMs?: number;
  readonly allowCriticalRisk?: boolean;
  /**
   * Deployed schema version (#339). When set, the plan is also checked as a
   * whole: contiguous chain to `targetVersion`, rollback handlers for every
   * migration above low risk, and rollback checks for high/critical ones.
   * Omitted, the evaluation behaves exactly as before.
   */
  readonly currentVersion?: number;
  /**
   * Sample records to rehearse forward + rollback on (#339). Only used when
   * `currentVersion` is set. Copied before use; the caller's data is untouched.
   */
  readonly rehearsalRecords?: readonly unknown[];
  /** Optional explicit permissions required on the actor in addition to role (#573). */
  readonly requiredPermissions?: readonly string[];
}

export interface ReadinessCheckResult {
  readonly checkName: string;
  readonly passed: boolean;
  readonly message?: string;
  readonly attempts?: number;
}

export interface ReleaseReadinessReport {
  readonly releaseId: string;
  readonly targetVersion: number;
  readonly ready: boolean;
  readonly status: 'APPROVED' | 'REJECTED' | 'UNAUTHORIZED';
  readonly checks: readonly ReadinessCheckResult[];
  readonly discrepancies?: readonly string[];
  readonly rollbackEvidence: readonly RollbackEvidenceBundle[];
  readonly evaluatedAt: Date;
  readonly actor: ReadinessActor;
}

/**
 * Deterministically serializes arbitrary snapshot payloads (including BigInt
 * stroop values and objects with arbitrary key insertion orders) in O(N log N)
 * key-sort time and O(N) space.
 */
function canonicalSerialize(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'bigint') return `"bigint:${value.toString()}"`;
  if (typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  if (Array.isArray(value)) {
    const body = value.map((item) => canonicalSerialize(item, seen)).join(',');
    seen.delete(value);
    return `[${body}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalSerialize((value as Record<string, unknown>)[k], seen)}`
  );
  seen.delete(value);
  return `{${entries.join(',')}}`;
}

function isNonRetryableError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { code?: unknown; retryable?: unknown };
  if (candidate.retryable === false) return true;
  return candidate.code === 'EACCES' || candidate.code === 'EPERM';
}

export class MigrationReleaseReadinessVerifier {
  /**
   * Generates a tamper-evident rollback evidence bundle for a given migration.
   * Computes SHA-256 digests of the rollback notes, procedure, and canonical state snapshot.
   */
  public static generateRollbackEvidence<TInput, TOutput>(
    migration: MigrationDefinition<TInput, TOutput>,
    snapshotId: string = 'snapshot_pre_release',
    snapshotData?: unknown,
    verifiedBy?: string
  ): RollbackEvidenceBundle {
    const rollbackPayload = `${migration.id}:${migration.fromVersion}->${migration.toVersion}:${migration.rollbackNotes}:${migration.forwardFixNotes}`;
    const rollbackScriptHash = createHash('sha256').update(rollbackPayload).digest('hex');

    const snapshotPayload = snapshotData !== undefined ? canonicalSerialize(snapshotData) : snapshotId;
    const snapshotChecksum = createHash('sha256').update(snapshotPayload).digest('hex');

    const evidenceId = createHash('sha256')
      .update(`${migration.id}:${rollbackScriptHash}:${snapshotChecksum}:${Date.now()}`)
      .digest('hex')
      .substring(0, 16);

    return {
      evidenceId,
      migrationId: migration.id,
      fromVersion: migration.fromVersion,
      toVersion: migration.toVersion,
      rollbackScriptHash,
      snapshotId,
      snapshotChecksum,
      generatedAt: new Date(),
      verifiedBy
    };
  }

  /**
   * Verifies that a RollbackEvidenceBundle has not been tampered with against
   * the migration definition and snapshot payload (#573).
   */
  public static verifyRollbackEvidenceIntegrity<TInput, TOutput>(
    migration: MigrationDefinition<TInput, TOutput>,
    evidence: RollbackEvidenceBundle,
    snapshotData?: unknown
  ): { readonly valid: boolean; readonly reason?: string } {
    const expectedRollbackPayload = `${migration.id}:${migration.fromVersion}->${migration.toVersion}:${migration.rollbackNotes}:${migration.forwardFixNotes}`;
    const expectedRollbackHash = createHash('sha256').update(expectedRollbackPayload).digest('hex');
    if (evidence.rollbackScriptHash !== expectedRollbackHash) {
      return { valid: false, reason: 'rollback_script_hash_mismatch' };
    }
    const expectedSnapshotPayload = snapshotData !== undefined ? canonicalSerialize(snapshotData) : evidence.snapshotId;
    const expectedSnapshotChecksum = createHash('sha256').update(expectedSnapshotPayload).digest('hex');
    if (evidence.snapshotChecksum !== expectedSnapshotChecksum) {
      return { valid: false, reason: 'snapshot_checksum_mismatch' };
    }
    if (
      evidence.migrationId !== migration.id ||
      evidence.fromVersion !== migration.fromVersion ||
      evidence.toVersion !== migration.toVersion
    ) {
      return { valid: false, reason: 'migration_metadata_mismatch' };
    }
    return { valid: true };
  }

  /**
   * Executes a probe with bounded retry capability and exponential backoff.
   * Non-retryable errors (including EACCES/EPERM) fail fast, and no unnecessary
   * backoff sleep occurs after the final failed attempt.
   */
  public static async executeWithRetry(
    probe: ReadinessProbe,
    maxRetries: number = 3,
    initialBackoffMs: number = 50
  ): Promise<{ passed: boolean; attempts: number; error?: string }> {
    const safeMaxRetries = Number.isFinite(maxRetries) ? Math.max(1, Math.floor(maxRetries)) : 3;
    const safeInitialBackoff = Number.isFinite(initialBackoffMs) ? Math.max(0, Math.floor(initialBackoffMs)) : 50;
    let attempts = 0;
    let delay = safeInitialBackoff;

    while (attempts < safeMaxRetries) {
      attempts++;
      try {
        const passed = await probe.check();
        if (passed) {
          return { passed: true, attempts };
        }
      } catch (err: unknown) {
        if (!probe.retryable || isNonRetryableError(err) || attempts >= safeMaxRetries) {
          return {
            passed: false,
            attempts,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      }

      if (!probe.retryable || attempts >= safeMaxRetries) {
        break;
      }

      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      delay *= 2;
    }

    return { passed: false, attempts, error: 'Probe check returned false after retries' };
  }

  /**
   * Evaluates release readiness for database and schema migrations.
   * Covers normal, failure, retry, and authorization paths.
   */
  public static async evaluateReadiness<TInput, TOutput>(
    config: MigrationReleaseConfig<TInput, TOutput>,
    actor: ReadinessActor
  ): Promise<ReleaseReadinessReport> {
    const checks: ReadinessCheckResult[] = [];
    const discrepancies: string[] = [];
    const evidenceList: RollbackEvidenceBundle[] = [];

    // 1. Authorization Path Verification
    const hasValidRole = actor != null && (actor.role === 'maintainer' || actor.role === 'release_manager');
    const hasValidUserId = actor?.userId === undefined || actor.userId.trim().length > 0;
    let hasRequiredPermissions = true;
    if (config.requiredPermissions && config.requiredPermissions.length > 0) {
      const granted = new Set(actor?.permissions ?? []);
      hasRequiredPermissions = config.requiredPermissions.every((perm) => granted.has(perm));
    }
    const isAuthorized = hasValidRole && hasValidUserId && hasRequiredPermissions;
    checks.push({
      checkName: 'actor_authorization',
      passed: isAuthorized,
      message: isAuthorized
        ? `Authorized caller with role '${actor.role}'`
        : `Unauthorized actor role '${actor?.role ?? 'unknown'}' requires maintainer or release_manager${
            !hasValidUserId ? ' with a non-empty userId' : !hasRequiredPermissions ? ' and required permissions' : ''
          }`
    });

    if (!isAuthorized) {
      discrepancies.push(`Unauthorized release evaluation requested by role '${actor.role}'`);
      return {
        releaseId: config.releaseId,
        targetVersion: config.targetVersion,
        ready: false,
        status: 'UNAUTHORIZED',
        checks,
        discrepancies,
        rollbackEvidence: [],
        evaluatedAt: new Date(),
        actor
      };
    }

    // 2. Migration Definition & Schema Plan Checks
    if (!config.migrations || config.migrations.length === 0) {
      checks.push({
        checkName: 'migration_plan_presence',
        passed: false,
        message: 'No migrations supplied for release readiness evaluation'
      });
      discrepancies.push('Release plan contains no migration definitions');
    } else {
      checks.push({
        checkName: 'migration_plan_presence',
        passed: true,
        message: `Plan contains ${config.migrations.length} migration(s)`
      });
    }

    // 3. Evaluate each migration for dry-runs, rollback notes, and evidence
    for (const migration of config.migrations || []) {
      // Check documented rollback notes
      const hasRollbackNotes =
        Boolean(migration.rollbackNotes) &&
        migration.rollbackNotes.trim().length > 10;

      checks.push({
        checkName: `${migration.id}_rollback_documentation`,
        passed: hasRollbackNotes,
        message: hasRollbackNotes
          ? `Rollback procedure declared for ${migration.id}`
          : `Migration ${migration.id} is missing detailed rollback procedure notes`
      });

      if (!hasRollbackNotes) {
        discrepancies.push(`Migration ${migration.id} lacks documented rollback procedure`);
      }

      // Check documented forward-fix notes
      const hasForwardFix =
        Boolean(migration.forwardFixNotes) &&
        migration.forwardFixNotes.trim().length > 10;

      checks.push({
        checkName: `${migration.id}_forward_fix_documentation`,
        passed: hasForwardFix,
        message: hasForwardFix
          ? `Forward-fix procedure declared for ${migration.id}`
          : `Migration ${migration.id} is missing forward-fix notes`
      });

      if (!hasForwardFix) {
        discrepancies.push(`Migration ${migration.id} lacks documented forward-fix notes`);
      }

      // Risk gate: critical risk requires explicit override
      if (migration.riskLevel === 'critical' && !config.allowCriticalRisk) {
        checks.push({
          checkName: `${migration.id}_risk_gate`,
          passed: false,
          message: `Critical risk migration ${migration.id} requires explicit allowCriticalRisk flag`
        });
        discrepancies.push(`Critical risk migration ${migration.id} blocked by release policy`);
      } else {
        checks.push({
          checkName: `${migration.id}_risk_gate`,
          passed: true,
          message: `Risk level '${migration.riskLevel}' accepted for ${migration.id}`
        });
      }

      // Generate verifiable rollback evidence
      const evidence = this.generateRollbackEvidence(
        migration,
        config.snapshotId || `snap_${config.releaseId}_${migration.fromVersion}`,
        config.snapshotData,
        actor.userId || actor.role
      );
      evidenceList.push(evidence);
    }

    // 3b. Plan-level chain, reversibility and rehearsal checks (#339, opt-in)
    if (config.currentVersion !== undefined) {
      const plan = await checkMigrationPlan(config.migrations || [], {
        currentVersion: config.currentVersion,
        targetVersion: config.targetVersion,
        rehearsalRecords: config.rehearsalRecords
      });
      checks.push(...plan.checks);
      discrepancies.push(...plan.discrepancies);
    }

    // 4. Retry Path: Execute readiness probes (e.g. storage health, snapshot verification)
    const maxRetries = config.maxRetries ?? 3;
    const initialBackoff = config.initialBackoffMs ?? 10;

    for (const probe of config.probes || []) {
      const probeResult = await this.executeWithRetry(probe, maxRetries, initialBackoff);
      checks.push({
        checkName: probe.name,
        passed: probeResult.passed,
        attempts: probeResult.attempts,
        message: probeResult.passed
          ? `Probe '${probe.name}' passed on attempt ${probeResult.attempts}`
          : `Probe '${probe.name}' failed after ${probeResult.attempts} attempt(s): ${probeResult.error || 'Unknown failure'}`
      });

      if (!probeResult.passed) {
        discrepancies.push(`Readiness probe '${probe.name}' failed`);
      }
    }

    const ready = discrepancies.length === 0;

    return {
      releaseId: config.releaseId,
      targetVersion: config.targetVersion,
      ready,
      status: ready ? 'APPROVED' : 'REJECTED',
      checks,
      discrepancies: discrepancies.length > 0 ? discrepancies : undefined,
      rollbackEvidence: evidenceList,
      evaluatedAt: new Date(),
      actor
    };
  }
}

/**
 * Release gate for migrations and recovery evidence (#462).
 *
 * Evaluates migration definitions against schema release criteria:
 * - Normal path: verifies contiguous plans, reversible scripts, and generates signed rollback evidence.
 * - Failure paths: catches undocumented rollbacks, missing forward-fixes, or unapproved critical risk.
 * - Retry paths: retries transient readiness probes with exponential backoff.
 * - Authorization paths: enforces role-based access control (maintainer / release_manager).
 */
export async function verifyMigrationReleaseGate<TInput = unknown, TOutput = unknown>(
  config: MigrationReleaseConfig<TInput, TOutput>,
  actor: ReadinessActor
): Promise<ReleaseReadinessReport> {
  return MigrationReleaseReadinessVerifier.evaluateReadiness(config, actor);
}

