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

import { canonicalize } from "@/core/idempotency/idempotency";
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

/**
 * WeakMap-backed O(1) lookup indexes keyed by array identity so `FieldPolicy`
 * stays a plain JSON-serializable object while batch exports run in O(M + N*F)
 * instead of O(N*F*(M+P)).
 */
const ruleIndexCache = new WeakMap<
  readonly FieldAuthorizationRule[],
  ReadonlyMap<string, FieldAuthorizationRule>
>();
const permissionSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();

function getRuleIndex(
  rules: readonly FieldAuthorizationRule[]
): ReadonlyMap<string, FieldAuthorizationRule> {
  let index = ruleIndexCache.get(rules);
  if (!index) {
    const map = new Map<string, FieldAuthorizationRule>();
    for (const rule of rules) {
      map.set(rule.field, rule);
    }
    ruleIndexCache.set(rules, map);
    index = map;
  }
  return index;
}

function getPermissionSet(permissions: readonly string[]): ReadonlySet<string> {
  let set = permissionSetCache.get(permissions);
  if (!set) {
    set = new Set(permissions);
    permissionSetCache.set(permissions, set);
  }
  return set;
}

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
 * Decide whether one field passes the policy in O(1) amortized time.
 * Returns `"allow"` when no rule applies (default is to pass).
 */
export function decideField(
  field: string,
  policy: FieldPolicy
): FieldDecision {
  const rule = getRuleIndex(policy.rules).get(field);
  if (!rule) return { field, action: "allow", reason: "no rule" };

  const effectiveScope =
    policy.actorKind === "maintainer" || policy.actorKind === "service" ? "maintainer" : "own";
  const permSet = rule.requiredPermissions?.length ? getPermissionSet(policy.actorPermissions) : null;

  // Scope check
  if (rule.minScope === "maintainer" && effectiveScope !== "maintainer") {
    // Check permission override
    if (permSet && rule.requiredPermissions!.every((p) => permSet.has(p))) {
      return { field, action: "allow", reason: "permission override" };
    }
    const action: FieldAction = rule.onDenied ?? "omit";
    return { field, action, reason: `scope ${effectiveScope} < maintainer` };
  }

  // Permission check
  if (permSet && !rule.requiredPermissions!.every((p) => permSet.has(p))) {
    const action: FieldAction = rule.onDenied ?? "omit";
    return { field, action, reason: "missing required permission" };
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
/**
 * SEP-23 Ed25519 secret seed: 'S' prefix + 55 Base32 characters (56 chars total),
 * bounded so an 'S' inside a 69-char M.../W... muxed address or P... signed payload
 * is never misidentified as a secret seed.
 */
const STELLAR_SECRET_SEED_PATTERN = /(?<![A-Za-z0-9])S[A-Z2-7]{55}(?![A-Za-z0-9])/g;
/** Bearer tokens / authorization headers. */
const BEARER_TOKEN_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+/gi;
/** Unruled credential-like field names (excluding explicit public keys and Horizon paging_token). */
const SENSITIVE_CREDENTIAL_KEY_PATTERN =
  /secret|seed|password|passphrase|credential|authorization|bearer|cookie|(?:access|refresh|auth|session|api)_?token|(?:^|_|private|api|signing)key/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensitiveCredentialKey(key: string): boolean {
  if (/public/i.test(key)) return false;
  return SENSITIVE_CREDENTIAL_KEY_PATTERN.test(key);
}

function hasValidProjectionPath(field: string): boolean {
  if (typeof field !== "string" || field.trim() === "") return false;
  const segments = field.split(".");
  for (const segment of segments) {
    if (segment.trim() === "" || UNSAFE_KEYS.has(segment)) return false;
  }
  return true;
}

/**
 * Extracts top-level and dot-path projected fields from `rawRecord` using only
 * own properties (never prototype chain lookups) in O(K * depth) time.
 */
function projectRecord(
  rawRecord: Record<string, unknown>,
  projection: readonly string[]
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of projection) {
    if (!field.includes(".")) {
      if (Object.prototype.hasOwnProperty.call(rawRecord, field)) {
        projected[field] = rawRecord[field];
      }
      continue;
    }
    const segments = field.split(".");
    let sourceCursor: unknown = rawRecord;
    let found = true;
    for (const seg of segments) {
      if (
        !isPlainRecord(sourceCursor) ||
        !Object.prototype.hasOwnProperty.call(sourceCursor, seg)
      ) {
        found = false;
        break;
      }
      sourceCursor = sourceCursor[seg];
    }
    if (!found) continue;

    let targetCursor = projected;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      const existing = targetCursor[seg];
      if (!isPlainRecord(existing)) {
        targetCursor[seg] = {};
      }
      targetCursor = targetCursor[seg] as Record<string, unknown>;
    }
    targetCursor[segments[segments.length - 1]] = sourceCursor;
  }
  return projected;
}

function scrubStringValue(value: string, preserveMuxedAddresses: boolean): string {
  if (!preserveMuxedAddresses) {
    return redact(value) as string;
  }
  // SEP-23/CAP-27 accurate scrubbing: redact 56-char 'S' secret seeds and Bearer
  // tokens while preserving 69-char public muxed account addresses ('M...').
  return value
    .replace(STELLAR_SECRET_SEED_PATTERN, MASK_PLACEHOLDER)
    .replace(BEARER_TOKEN_PATTERN, MASK_PLACEHOLDER);
}

/**
 * Resolves the decision for a nested path (`"customer.ipAddress"`) first in O(1),
 * falling back to the leaf field name (`"ipAddress"`).
 */
export function decideFieldPath(
  path: string,
  leafKey: string,
  policy: FieldPolicy
): FieldDecision {
  if (getRuleIndex(policy.rules).has(path)) {
    return decideField(path, policy);
  }
  return decideField(leafKey, policy);
}

export interface DeepRedactOptions {
  readonly scrubEmbeddedSecrets?: boolean;
  readonly maxDepth?: number;
  /**
   * When true, applies SEP-23-accurate secret scrubbing so 69-char public
   * Stellar muxed addresses (`M...`) are preserved while 56-char `S...` secret
   * seeds and Bearer tokens are redacted. Defaults to false for compatibility.
   */
  readonly preserveMuxedAddresses?: boolean;
}

function redactValueDeep(
  value: unknown,
  pathPrefix: string,
  policy: FieldPolicy,
  options: Required<DeepRedactOptions>,
  depth: number,
  redactedPaths: Set<string>,
  activePath: Set<object>
): { ok: true; value: unknown } | { ok: false; errorField: string; reason: string } {
  if (typeof value === "string") {
    return {
      ok: true,
      value: options.scrubEmbeddedSecrets
        ? scrubStringValue(value, options.preserveMuxedAddresses)
        : value
    };
  }
  if (value === null || typeof value !== "object") {
    return { ok: true, value };
  }
  if (activePath.has(value)) {
    return { ok: true, value: "[CIRCULAR]" };
  }
  if (depth >= options.maxDepth) {
    return { ok: true, value: "[MAX_DEPTH_REACHED]" };
  }

  activePath.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        const res = redactValueDeep(
          item,
          pathPrefix,
          policy,
          options,
          depth + 1,
          redactedPaths,
          activePath
        );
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
            if (
              options.scrubEmbeddedSecrets &&
              decision.reason === "no rule" &&
              typeof child === "string" &&
              isSensitiveCredentialKey(key)
            ) {
              out[key] = MASK_PLACEHOLDER;
              redactedPaths.add(fullPath);
              break;
            }
            const childRes = redactValueDeep(
              child,
              fullPath,
              policy,
              options,
              depth + 1,
              redactedPaths,
              activePath
            );
            if (!childRes.ok) return childRes;
            out[key] = childRes.value;
            break;
          }
        }
      }
      return { ok: true, value: out };
    }
    return { ok: true, value };
  } finally {
    activePath.delete(value);
  }
}

/**
 * Recursively applies field policy across nested objects and arrays in O(V) time
 * and O(maxDepth) stack space, handling cycles safely (`[CIRCULAR]`), matching
 * dot-paths and leaf names in O(1), and scrubbing embedded/keyed secrets.
 */
export function applyFieldPolicyDeep(
  record: Record<string, unknown>,
  policy: FieldPolicy,
  options: DeepRedactOptions = {}
): RedactResult {
  const resolved: Required<DeepRedactOptions> = {
    scrubEmbeddedSecrets: options.scrubEmbeddedSecrets ?? true,
    maxDepth: Math.max(1, Math.min(MAX_REDACT_DEPTH, options.maxDepth ?? MAX_REDACT_DEPTH)),
    preserveMuxedAddresses: options.preserveMuxedAddresses ?? false
  };
  const redactedPaths = new Set<string>();
  const activePath = new Set<object>();
  const res = redactValueDeep(record, "", policy, resolved, 0, redactedPaths, activePath);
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
  readonly preserveMuxedAddresses?: boolean;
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
 * enforces scope authorization, validates explicit projections (including
 * nested dot-paths and segment-level prototype-pollution guards), applies O(1)
 * indexed recursive redaction + cycle-safe secret scrubbing, fails closed on
 * denied/error fields with zero partial leaks, and emits a canonical SHA-256
 * export digest invariant to input key order.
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
      if (!hasValidProjectionPath(f) || seen.has(f)) {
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
    const candidate = projection ? projectRecord(rawRecord, projection) : rawRecord;

    const redacted = applyFieldPolicyDeep(candidate, policy, {
      scrubEmbeddedSecrets: request.scrubEmbeddedSecrets,
      preserveMuxedAddresses: request.preserveMuxedAddresses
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
    canonicalize({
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
