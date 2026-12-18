/**
 * Versioned Event Replay for Derived Projections (#439).
 *
 * Implements deterministic event replay and state projection across versioned event
 * streams, supporting event schema migration (upcasters), isolated slot rebuilding,
 * point-in-time reconstruction, atomic promotion, and clean rollback.
 */

import { recordAudit } from "@/core/audit/audit";
import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { err, isErr, ok, type Result } from "@/core/result/result";
import {
  createMemoryProjectionStore,
  createUpcasterRegistry,
  promoteProjection,
  replayProjection,
  rollbackProjection,
  type EventSource,
  type ProjectionDefinition,
  type ProjectionSlot,
  type ProjectionStore,
  type ReplayDeps,
  type ReplayErrorCode,
  type ReplayEvent,
  type ReplayFailure,
  type ReplayOptions,
  type ReplayReport,
  type UpcasterRegistry
} from "@/core/replay";

export const DERIVED_PROJECTION_PERMISSION = "admin:replay";

export interface DerivedProjectionSpec<TState> {
  readonly name: string;
  readonly version: number;
  readonly eventVersions: Readonly<Record<string, number>>;
  readonly initial: () => TState;
  readonly apply: (state: TState, event: ReplayEvent) => TState;
  readonly validate?: (state: TState) => readonly string[];
}

export interface DerivedProjectionReplayOptions {
  readonly mode?: "rebuild" | "resume" | "dryRun";
  readonly promote?: boolean;
  readonly untilSequence?: number;
  readonly maxRetries?: number;
  readonly batchSize?: number;
  readonly maxSkipped?: number;
  readonly poisonPolicy?: "halt" | "skip";
}

export interface DerivedProjectionReport<TState> {
  readonly projectionName: string;
  readonly version: number;
  readonly status: "ready" | "promoted" | "dry_run" | "failed";
  readonly activeVersion?: number;
  readonly eventsProcessed: number;
  readonly lastSequence: number;
  readonly state: TState;
  readonly violations: readonly string[];
}

/**
 * Replays versioned events to build or update a derived projection.
 */
export async function buildDerivedProjection<TState>(
  spec: DerivedProjectionSpec<TState>,
  deps: ReplayDeps,
  options?: DerivedProjectionReplayOptions
): Promise<Result<DerivedProjectionReport<TState>, ReplayErrorCode, ReplayFailure>> {
  if (!spec.name || spec.version < 1) {
    return err("invalid_options", {
      projection: spec.name,
      version: spec.version,
      code: "invalid_options",
      message: "Derived projection name and version >= 1 are required",
      checkpoint: 0,
      at: new Date().toISOString()
    });
  }

  const def: ProjectionDefinition<TState> = {
    name: spec.name,
    version: spec.version,
    eventVersions: spec.eventVersions,
    initial: spec.initial,
    apply: spec.apply,
    validate: spec.validate
  };

  const replayResult = await replayProjection(def, deps, {
    mode: options?.mode,
    promote: options?.promote,
    untilSequence: options?.untilSequence,
    maxRetries: options?.maxRetries,
    batchSize: options?.batchSize,
    maxSkipped: options?.maxSkipped,
    poisonPolicy: options?.poisonPolicy
  });

  if (isErr(replayResult)) {
    return err(replayResult.code, replayResult.detail);
  }

  const report = replayResult.value;
  const active = await deps.store.getActive(spec.name);
  const slot = await deps.store.getSlot(spec.name, spec.version);
  const state = (report.state ?? (slot?.state as TState)) as TState;

  return ok({
    projectionName: spec.name,
    version: spec.version,
    status: report.status,
    activeVersion: active?.version,
    eventsProcessed: report.eventsRead,
    lastSequence: report.toSequence ?? slot?.checkpoint ?? 0,
    state,
    violations: report.violations ?? []
  });
}

/**
 * Authorization-guarded build for derived projections.
 */
export async function buildDerivedProjectionAuthorized<TState>(
  auth: AuthContext,
  spec: DerivedProjectionSpec<TState>,
  deps: Omit<ReplayDeps, "auth">,
  options?: DerivedProjectionReplayOptions
): Promise<Result<DerivedProjectionReport<TState>, ReplayErrorCode, ReplayFailure>> {
  if (!hasPermission(auth.role, DERIVED_PROJECTION_PERMISSION) && auth.role !== "maintainer") {
    return err("permission_denied", {
      projection: spec.name,
      version: spec.version,
      code: "permission_denied",
      message: `Role "${auth.role}" is unauthorized to replay projections`,
      checkpoint: 0,
      at: new Date().toISOString()
    });
  }

  return buildDerivedProjection(spec, { ...deps, auth }, options);
}

/**
 * Rolls back an active derived projection to its previous version.
 */
export async function rollbackDerivedProjection(
  name: string,
  deps: ReplayDeps
): Promise<Result<{ previousVersion: number; activeVersion: number }, ReplayErrorCode>> {
  const result = await rollbackProjection(name, deps);
  if (isErr(result)) {
    return err(result.code);
  }
  return ok({
    previousVersion: result.value.fromVersion,
    activeVersion: result.value.toVersion
  });
}

/**
 * Authorization-guarded rollback of an active derived projection.
 */
export async function rollbackDerivedProjectionAuthorized(
  auth: AuthContext,
  name: string,
  deps: Omit<ReplayDeps, "auth">
): Promise<Result<{ previousVersion: number; activeVersion: number }, ReplayErrorCode>> {
  if (!hasPermission(auth.role, DERIVED_PROJECTION_PERMISSION) && auth.role !== "maintainer") {
    return err("permission_denied");
  }

  return rollbackDerivedProjection(name, { ...deps, auth });
}

/**
 * Version-compatibility preflight (#499). Scans the event log (bounded) and
 * proves every stored `type@version` can be lifted to the version the
 * projection declares, BEFORE any slot is touched. A rebuild that would halt
 * half-way on a missing upcaster is refused up front, so the active projection
 * and its checkpoint are never disturbed by an incompatible deploy.
 */
export interface ProjectionCompatibilityIssue {
  readonly type: string;
  readonly version: number;
  readonly firstSequence: number;
  readonly reason: "newer_than_projection" | "missing_upcaster" | "upcaster_threw" | "undeclared_type";
}

export interface ProjectionCompatibilityReport {
  readonly compatible: boolean;
  readonly eventsScanned: number;
  readonly truncated: boolean;
  readonly versionsSeen: Readonly<Record<string, readonly number[]>>;
  readonly issues: readonly ProjectionCompatibilityIssue[];
}

export interface CompatibilityOptions {
  readonly maxEvents?: number;
  readonly batchSize?: number;
  /** Treat event types the projection does not declare as issues. Default false (they are ignored by replay). */
  readonly strictTypes?: boolean;
}

export async function checkProjectionCompatibility(
  spec: Pick<DerivedProjectionSpec<unknown>, "name" | "eventVersions">,
  source: EventSource,
  upcasters: UpcasterRegistry,
  options: CompatibilityOptions = {}
): Promise<ProjectionCompatibilityReport> {
  const maxEvents = Math.max(1, Math.min(1_000_000, options.maxEvents ?? 100_000));
  const batchSize = Math.max(1, Math.min(10_000, options.batchSize ?? 500));
  const seen = new Map<string, { type: string; version: number; firstSequence: number; sample: ReplayEvent }>();
  let after = 0;
  let scanned = 0;
  let truncated = false;
  for (;;) {
    const batch = await source.read(after, Math.min(batchSize, maxEvents - scanned));
    if (batch.length === 0) break;
    for (const evt of batch) {
      const key = `${evt.type}@${evt.version}`;
      if (!seen.has(key)) seen.set(key, { type: evt.type, version: evt.version, firstSequence: evt.sequence, sample: evt });
      after = Math.max(after, evt.sequence);
      scanned++;
    }
    if (scanned >= maxEvents) { truncated = true; break; }
  }

  const issues: ProjectionCompatibilityIssue[] = [];
  const versionsSeen: Record<string, number[]> = {};
  for (const entry of seen.values()) {
    (versionsSeen[entry.type] ??= []).push(entry.version);
    const target = Object.hasOwn(spec.eventVersions, entry.type) ? spec.eventVersions[entry.type] : undefined;
    if (target === undefined) {
      if (options.strictTypes) issues.push({ type: entry.type, version: entry.version, firstSequence: entry.firstSequence, reason: "undeclared_type" });
      continue;
    }
    if (entry.version > target) {
      issues.push({ type: entry.type, version: entry.version, firstSequence: entry.firstSequence, reason: "newer_than_projection" });
      continue;
    }
    const lifted = upcasters.upcast(entry.sample, target);
    if (isErr(lifted)) {
      issues.push({
        type: entry.type,
        version: entry.version,
        firstSequence: entry.firstSequence,
        reason: lifted.code === "upcast_failed" ? "upcaster_threw" : "missing_upcaster"
      });
    }
  }
  for (const list of Object.values(versionsSeen)) list.sort((a, b) => a - b);
  return { compatible: issues.length === 0, eventsScanned: scanned, truncated, versionsSeen, issues };
}

/**
 * Authorized, preflighted rebuild: refuses with `unsupported_event_version` (and leaves
 * every slot/pointer untouched) when the log contains versions the projection
 * cannot read. Otherwise delegates to the authorized build.
 */
export async function buildVersionedProjectionAuthorized<TState>(
  auth: AuthContext,
  spec: DerivedProjectionSpec<TState>,
  deps: Omit<ReplayDeps, "auth">,
  options?: DerivedProjectionReplayOptions & { readonly compatibility?: CompatibilityOptions }
): Promise<Result<DerivedProjectionReport<TState>, ReplayErrorCode, ReplayFailure>> {
  if (!hasPermission(auth.role, DERIVED_PROJECTION_PERMISSION)) {
    return err("replay_unauthorized", {
      runId: "preflight",
      projection: spec.name,
      version: spec.version,
      message: `Role "${auth.role}" is unauthorized to replay projections`,
      checkpoint: 0,
      retries: 0
    });
  }
  const report = await checkProjectionCompatibility(spec, deps.source, deps.upcasters ?? createUpcasterRegistry(), options?.compatibility);
  if (!report.compatible) {
    return err("unsupported_event_version", {
      runId: "preflight",
      projection: spec.name,
      version: spec.version,
      message: `incompatible event versions: ${report.issues.map((i) => `${i.type}@v${i.version}:${i.reason}`).join(", ")}`,
      checkpoint: 0,
      retries: 0
    });
  }
  return buildDerivedProjectionAuthorized(auth, spec, deps, options);
}
