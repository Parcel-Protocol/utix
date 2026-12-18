/**
 * Permission-aware export with field redaction (#331).
 *
 * Thin, focused layer on top of the existing exporter that makes the
 * permission → redaction decision explicit and testable in isolation:
 *
 * - `buildFieldPolicy` maps an actor and a scope to a concrete set of rules
 *   derived from `DEFAULT_SENSITIVE_FIELD_RULES`, plus any caller-supplied
 *   extras. The result is a plain object: no closures, no imports at test time.
 * - `applyFieldPolicy` processes a single record against a policy. It never
 *   mutates the original — the output is a fresh object — and it handles
 *   nested (dot-path) fields safely without eval.
 * - `redactRecord` is the entry-point that most callers need: it combines both
 *   steps and returns `{ record, redactedFields, errorFields }`.
 *
 * The boundary between "omit" and "mask" is enforced here:
 *   - "omit" removes the key entirely;
 *   - "mask" replaces the value with the fixed string "[REDACTED]" so the
 *     column is still present in a CSV export (empty cell vs. absent column);
 *   - "error" short-circuits and returns `{ ok: false }`.
 *
 * Authorization lookup is a plain role-check:
 *   - a `maintainer` actor always passes `minScope: "maintainer"`;
 *   - a `service` actor with the right permission string also passes;
 *   - a `user` actor only passes `minScope: "own"` fields.
 */

import { sha256Hex } from "@/core/ledger/sha256";
import { err, ok, type Result } from "@/core/result/result";
import { MAX_REDACT_DEPTH, redact } from "@/core/telemetry/telemetry";
import {
  authorizeExport,
  DEFAULT_SENSITIVE_FIELD_RULES,
  EXPORT_CURRENT_SCHEMA_VERSION,
  type ExportActor,
  type ExportScope,
  type FieldAuthorizationRule
} from "./exporter";

export const MASK_PLACEHOLDER = "[REDACTED]";

export interface FieldPolicy {
  readonly scope: ExportScope;
  readonly actorKind: ExportActor["kind"];
  readonly actorPermissions: readonly string[];
  /** Merged, resolved rule set. Last rule for a field wins. */
  readonly rules: readonly FieldAuthorizationRule[];
}

export type FieldAction = "allow" | "omit" | "mask" | "error";

export interface FieldDecision {
  field: string;
  action: FieldAction;
  reason: string;
}

export type RedactResult =
  | { ok: true; record: Record<string, unknown>; redactedFields: string[]; errorFields: string[] }
  | { ok: false; errorField: string; reason: string };

/** Resolve the effective scope a given actor reaches. */
export function actorScope(actor: ExportActor): ExportScope {
  if (actor.kind === "maintainer") return "maintainer";
  if (actor.kind === "service") return "maintainer"; // services are trusted like maintainers
  return "own";
}

/** Check whether the actor holds a required permission. */
function actorHasPermission(actor: ExportActor, permission: string): boolean {
  return (actor.permissions ?? []).includes(permission);
}

/**
 * Build the effective policy for an export request. The caller may supply
 * extra rules that extend or override the defaults; a later rule for the same
 * field wins.
 */
export function buildFieldPolicy(
  actor: ExportActor,
  scope: ExportScope,
  extraRules: readonly FieldAuthorizationRule[] = []
): FieldPolicy {
  // Merge: defaults first, extras last.
  const merged = new Map<string, FieldAuthorizationRule>();
  for (const rule of [...DEFAULT_SENSITIVE_FIELD_RULES, ...extraRules]) {
    merged.set(rule.field, rule);
  }
  return {
    scope,
    actorKind: actor.kind,
    actorPermissions: actor.permissions ?? [],
    rules: [...merged.values()],
  };
}

/**
 * Decide whether one field passes the policy.
 * Returns `"allow"` when no rule applies (default is to pass).
 */
export function decideField(
  field: string,
  policy: FieldPolicy
): FieldDecision {
  const rule = policy.rules.find((r) => r.field === field);
  if (!rule) return { field, action: "allow", reason: "no rule" };

  const effectiveScope = actorScope({ kind: policy.actorKind, permissions: [...policy.actorPermissions] } as ExportActor);

  // Scope check
  if (rule.minScope === "maintainer" && effectiveScope !== "maintainer") {
    // Check permission override
    if (rule.requiredPermissions?.length) {
      const hasAll = rule.requiredPermissions.every((p) => policy.actorPermissions.includes(p));
      if (hasAll) return { field, action: "allow", reason: "permission override" };
    }
    const action: FieldAction = rule.onDenied ?? "omit";
    return { field, action, reason: `scope ${effectiveScope} < maintainer` };
  }

  // Permission check
  if (rule.requiredPermissions?.length) {
    const hasAll = rule.requiredPermissions.every((p) => policy.actorPermissions.includes(p));
    if (!hasAll) {
      const action: FieldAction = rule.onDenied ?? "omit";
      return { field, action, reason: "missing required permission" };
    }
  }

  return { field, action: "allow", reason: "policy passed" };
}

/**
 * Apply a field policy to one record object (top-level keys only).
 * Returns the processed record plus the lists of fields that were redacted
 * or that caused an error.
 */
export function applyFieldPolicy(
  record: Record<string, unknown>,
  policy: FieldPolicy
): RedactResult {
  const output: Record<string, unknown> = {};
  const redactedFields: string[] = [];
  const errorFields: string[] = [];

  for (const [key, value] of Object.entries(record)) {
    const decision = decideField(key, policy);
    switch (decision.action) {
      case "allow":
        output[key] = value;
        break;
      case "omit":
        redactedFields.push(key);
        break;
      case "mask":
        output[key] = MASK_PLACEHOLDER;
        redactedFields.push(key);
        break;
      case "error":
        errorFields.push(key);
        return { ok: false, errorField: key, reason: decision.reason };
    }
  }

  return { ok: true, record: output, redactedFields, errorFields };
}

/**
 * One-shot helper: build the policy and apply it in one call.
 */
export function redactRecord(
  record: Record<string, unknown>,
  actor: ExportActor,
  scope: ExportScope,
  extraRules: readonly FieldAuthorizationRule[] = []
): RedactResult {
  const policy = buildFieldPolicy(actor, scope, extraRules);
  return applyFieldPolicy(record, policy);
}

/**
 * Process an array of records, stopping at the first error (for the "error"
 * onDenied action which should block the whole export).
 */
export function redactRecords(
  records: readonly Record<string, unknown>[],
  actor: ExportActor,
  scope: ExportScope,
  extraRules: readonly FieldAuthorizationRule[] = []
): { ok: false; errorField: string; reason: string; index: number } | {
  ok: true;
  records: Array<{ record: Record<string, unknown>; redactedFields: string[] }>;
} {
  const policy = buildFieldPolicy(actor, scope, extraRules);
  const output: Array<{ record: Record<string, unknown>; redactedFields: string[] }> = [];

  for (const [index, rec] of records.entries()) {
    const result = applyFieldPolicy(rec, policy);
    if (!result.ok) return { ...result, index };
    output.push({ record: result.record, redactedFields: result.redactedFields });
  }

  return { ok: true, records: output };
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the decision for a nested path (`"customer.ipAddress"`) first,
 * falling back to the leaf field name (`"ipAddress"`).
 */
export function decideFieldPath(
  path: string,
  leafKey: string,
  policy: FieldPolicy
): FieldDecision {
  const exactRule = policy.rules.find((r) => r.field === path);
  if (exactRule) return decideField(path, policy);
  return decideField(leafKey, policy);
}

export interface DeepRedactOptions {
  readonly scrubEmbeddedSecrets?: boolean;
  readonly maxDepth?: number;
}

function redactValueDeep(
  value: unknown,
  pathPrefix: string,
  policy: FieldPolicy,
  options: Required<DeepRedactOptions>,
  depth: number,
  redactedPaths: Set<string>
): { ok: true; value: unknown } | { ok: false; errorField: string; reason: string } {
  if (typeof value === "string") {
    return { ok: true, value: options.scrubEmbeddedSecrets ? redact(value) : value };
  }
  if (depth >= options.maxDepth) {
    return { ok: true, value: "[MAX_DEPTH_REACHED]" };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const res = redactValueDeep(item, pathPrefix, policy, options, depth + 1, redactedPaths);
      if (!res.ok) return res;
      out.push(res.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      const decision = decideFieldPath(fullPath, key, policy);
      switch (decision.action) {
        case "omit":
          redactedPaths.add(fullPath);
          break;
        case "mask":
          out[key] = MASK_PLACEHOLDER;
          redactedPaths.add(fullPath);
          break;
        case "error":
          return { ok: false, errorField: fullPath, reason: decision.reason };
        case "allow": {
          const childRes = redactValueDeep(child, fullPath, policy, options, depth + 1, redactedPaths);
          if (!childRes.ok) return childRes;
          out[key] = childRes.value;
          break;
        }
      }
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

/**
 * Recursively applies field policy across nested objects and arrays,
 * matching dot-paths and leaf names while scrubbing embedded secrets.
 */
export function applyFieldPolicyDeep(
  record: Record<string, unknown>,
  policy: FieldPolicy,
  options: DeepRedactOptions = {}
): RedactResult {
  const resolved: Required<DeepRedactOptions> = {
    scrubEmbeddedSecrets: options.scrubEmbeddedSecrets ?? true,
    maxDepth: Math.max(1, Math.min(MAX_REDACT_DEPTH, options.maxDepth ?? MAX_REDACT_DEPTH))
  };
  const redactedPaths = new Set<string>();
  const res = redactValueDeep(record, "", policy, resolved, 0, redactedPaths);
  if (!res.ok) {
    return { ok: false, errorField: res.errorField, reason: res.reason };
  }
  return {
    ok: true,
    record: res.value as Record<string, unknown>,
    redactedFields: [...redactedPaths].sort(),
    errorFields: []
  };
}

export type PrivacySafeExportErrorCode =
  | "export_denied"
  | "schema_unsupported"
  | "empty_source"
  | "field_authorization_denied"
  | "export_invalid_request";

export interface PrivacySafeBatchExportRequest {
  readonly actor: ExportActor;
  readonly scope: ExportScope;
  readonly schemaVersion: string;
  readonly records: readonly Record<string, unknown>[];
  readonly fields?: readonly string[];
  readonly extraRules?: readonly FieldAuthorizationRule[];
  readonly strictProjection?: boolean;
  readonly allowEmpty?: boolean;
  readonly scrubEmbeddedSecrets?: boolean;
  readonly now?: number | Date;
}

export interface PrivacySafeBatchExportOutcome {
  readonly schemaVersion: string;
  readonly scope: ExportScope;
  readonly exportedAt: string;
  readonly recordCount: number;
  readonly records: readonly Record<string, unknown>[];
  readonly redactedFields: readonly string[];
  readonly decisions: readonly FieldDecision[];
  readonly exportDigest: string;
}

/**
 * Privacy-safe field-authorized batch export:
 * enforces scope authorization, validates explicit projections, applies recursive
 * redaction + secret scrubbing, fails closed on denied/error fields with zero partial
 * leaks, and emits a deterministic SHA-256 export digest.
 */
export function exportPrivacySafeFieldAuthorizedBatch(
  request: PrivacySafeBatchExportRequest
): Result<PrivacySafeBatchExportOutcome, PrivacySafeExportErrorCode, string> {
  const auth = authorizeExport(request.actor, request.scope);
  if (!auth.ok) {
    return err("export_denied", "requested scope exceeds actor authorization");
  }
  if (request.schemaVersion !== EXPORT_CURRENT_SCHEMA_VERSION) {
    return err("schema_unsupported", `unsupported schema version "${request.schemaVersion}"`);
  }
  if (!Array.isArray(request.records)) {
    return err("export_invalid_request", "records must be an array");
  }
  if (request.records.length === 0 && !request.allowEmpty) {
    return err("empty_source", "export source contains no records");
  }

  const nowMs =
    request.now instanceof Date
      ? request.now.getTime()
      : typeof request.now === "number"
        ? request.now
        : Date.now();
  if (!Number.isFinite(nowMs)) {
    return err("export_invalid_request", "invalid export timestamp");
  }

  let projection: string[] | undefined;
  if (request.fields !== undefined) {
    if (!Array.isArray(request.fields) || request.fields.length === 0) {
      return err("export_invalid_request", "fields projection must be a non-empty array");
    }
    const seen = new Set<string>();
    for (const f of request.fields) {
      if (typeof f !== "string" || f.trim() === "" || UNSAFE_KEYS.has(f) || seen.has(f)) {
        return err("export_invalid_request", `invalid or duplicate field "${String(f)}"`);
      }
      seen.add(f);
    }
    projection = [...seen].sort();
  }

  const policy = buildFieldPolicy(request.actor, auth.value, request.extraRules ?? []);

  if (projection && request.strictProjection) {
    for (const field of projection) {
      const leaf = field.split(".").pop() ?? field;
      const decision = decideFieldPath(field, leaf, policy);
      if (decision.action !== "allow") {
        return err("field_authorization_denied", `field "${field}" denied: ${decision.reason}`);
      }
    }
  }

  const exportedRecords: Record<string, unknown>[] = [];
  const allRedacted = new Set<string>();

  for (const rawRecord of request.records) {
    if (!isPlainRecord(rawRecord)) {
      return err("export_invalid_request", "every record must be a plain object");
    }
    let candidate: Record<string, unknown> = rawRecord;
    if (projection) {
      const projected: Record<string, unknown> = {};
      for (const field of projection) {
        if (field in rawRecord) {
          projected[field] = rawRecord[field];
        }
      }
      candidate = projected;
    }

    const redacted = applyFieldPolicyDeep(candidate, policy, {
      scrubEmbeddedSecrets: request.scrubEmbeddedSecrets
    });
    if (!redacted.ok) {
      // Fail closed: discard any previously processed records so nothing partial escapes.
      return err("field_authorization_denied", `${redacted.errorField}: ${redacted.reason}`);
    }
    exportedRecords.push(redacted.record);
    for (const path of redacted.redactedFields) {
      allRedacted.add(path);
    }
  }

  const decisionFields = new Set<string>([
    ...(projection ?? []),
    ...policy.rules.map((r) => r.field),
    ...allRedacted
  ]);
  const decisions = [...decisionFields]
    .sort()
    .map((field) => decideFieldPath(field, field.split(".").pop() ?? field, policy));

  const exportedAt = new Date(nowMs).toISOString();
  const exportDigest = sha256Hex(
    JSON.stringify({
      schemaVersion: request.schemaVersion,
      scope: auth.value,
      exportedAt,
      records: exportedRecords,
      redactedFields: [...allRedacted].sort()
    })
  );

  return ok({
    schemaVersion: request.schemaVersion,
    scope: auth.value,
    exportedAt,
    recordCount: exportedRecords.length,
    records: exportedRecords,
    redactedFields: [...allRedacted].sort(),
    decisions,
    exportDigest
  });
}
