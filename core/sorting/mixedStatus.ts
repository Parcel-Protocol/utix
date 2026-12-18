/** A stable, total order for operational records and their event streams. */

import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission, type Permission } from "@/core/auth/types";
import { err, ok, type Result } from "@/core/result/result";

export interface MixedStatusRecord {
  readonly id: string;
  readonly status: string;
  readonly updatedAt?: string | number | Date | null;
  readonly sequence?: number | null;
}

export interface MixedStatusEvent {
  readonly id: string;
  readonly status: string;
  readonly at?: string | number | Date | null;
  readonly sequence?: number | null;
}

/** Actionable/unsafe states precede in-flight and terminal states. */
export const STATUS_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  failed: 0,
  dead_lettered: 0,
  interrupted: 1,
  retrying: 1,
  pending: 2,
  queued: 2,
  running: 3,
  succeeded: 4,
  completed: 4,
  resolved: 4,
  skipped: 5,
  abandoned: 6,
  cancelled: 6
});

function text(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function time(value: string | number | Date | null | undefined): number {
  if (value === null || value === undefined) return Number.NEGATIVE_INFINITY;
  const parsed = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function priority(status: string): number {
  return STATUS_PRIORITY[status] ?? 7;
}

function sequence(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/** Status first, then newest update, highest sequence, status text and id. */
export function compareMixedStatusRecords<T extends MixedStatusRecord>(a: T, b: T): number {
  return priority(a.status) - priority(b.status) ||
    time(b.updatedAt) - time(a.updatedAt) ||
    sequence(b.sequence) - sequence(a.sequence) ||
    text(a.status, b.status) ||
    text(a.id, b.id);
}

/** Newest event first, then status, sequence and id for timestamp ties. */
export function compareMixedStatusEvents<T extends MixedStatusEvent>(a: T, b: T): number {
  return time(b.at) - time(a.at) ||
    priority(a.status) - priority(b.status) ||
    sequence(b.sequence) - sequence(a.sequence) ||
    text(a.status, b.status) ||
    text(a.id, b.id);
}

export interface DeterministicSortOptions<T> {
  readonly isVisible?: (item: T) => boolean;
}

export interface KeysetPageOptions<T> extends DeterministicSortOptions<T> {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface KeysetPageResult<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly nextCursor?: string;
  readonly hasMore: boolean;
}

export interface DeterministicOrderingVerification {
  readonly isDeterministic: boolean;
  readonly inversions: number;
  readonly violations: readonly string[];
}

export function sortMixedStatusRecords<T extends MixedStatusRecord>(
  records: readonly T[],
  options?: DeterministicSortOptions<T>
): T[] {
  const filtered = options?.isVisible ? records.filter(options.isVisible) : records;
  return [...filtered].sort(compareMixedStatusRecords);
}

export function sortMixedStatusEvents<T extends MixedStatusEvent>(
  events: readonly T[],
  options?: DeterministicSortOptions<T>
): T[] {
  const filtered = options?.isVisible ? events.filter(options.isVisible) : events;
  return [...filtered].sort(compareMixedStatusEvents);
}

/** Explicit aliases for status feeds and event feeds exposed by callers. */
export const sortStatusList = sortMixedStatusRecords;
export const sortEventList = sortMixedStatusEvents;

export type MixedStatusErrorCode =
  | "permission_denied"
  | "invalid_pagination"
  | "invalid_cursor"
  | "invalid_records";

export interface AuthorizedMixedStatusOptions<T> extends DeterministicSortOptions<T> {
  readonly requiredPermission?: Permission;
  readonly canView?: (auth: AuthContext, item: T) => boolean;
}

export interface AuthorizedKeysetPageOptions<T> extends AuthorizedMixedStatusOptions<T> {
  readonly cursor?: string;
  readonly limit?: number;
  readonly includeKeysetCursor?: boolean;
}

export interface MergeMixedStatusOptions<T> {
  readonly isVisible?: (item: T) => boolean;
  readonly onConflict?: "keep_better_rank" | "prefer_incoming" | "prefer_existing";
}

const KEYSET_PREFIX = "ms1:";
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 200;

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_LIMIT;
  return Math.max(1, Math.floor(limit));
}

function encodeBase64Url(input: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(input, "utf8").toString("base64url");
  }
  return btoa(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(input: string): string | null {
  try {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(input, "base64url").toString("utf8");
    }
    const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
    return atob(padded);
  } catch {
    return null;
  }
}

export function encodeMixedStatusKeysetCursor(anchor: MixedStatusRecord | MixedStatusEvent): string {
  const payload =
    "updatedAt" in anchor
      ? {
          k: "r",
          id: anchor.id,
          status: anchor.status,
          updatedAt: anchor.updatedAt instanceof Date ? anchor.updatedAt.toISOString() : anchor.updatedAt ?? null,
          sequence: anchor.sequence ?? null
        }
      : {
          k: "e",
          id: anchor.id,
          status: anchor.status,
          at: (anchor as MixedStatusEvent).at instanceof Date
            ? ((anchor as MixedStatusEvent).at as Date).toISOString()
            : (anchor as MixedStatusEvent).at ?? null,
          sequence: anchor.sequence ?? null
        };
  return `${KEYSET_PREFIX}${encodeBase64Url(JSON.stringify(payload))}`;
}

export function decodeMixedStatusKeysetCursor(
  cursor: string | undefined
): { kind: "record"; anchor: MixedStatusRecord } | { kind: "event"; anchor: MixedStatusEvent } | null {
  if (!cursor || !cursor.startsWith(KEYSET_PREFIX)) return null;
  const decoded = decodeBase64Url(cursor.slice(KEYSET_PREFIX.length));
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null) return null;
    if (typeof parsed.id !== "string" || parsed.id.length === 0) return null;
    if (typeof parsed.status !== "string") return null;
    const seq = typeof parsed.sequence === "number" && Number.isFinite(parsed.sequence) ? parsed.sequence : null;
    if (parsed.k === "r") {
      return {
        kind: "record",
        anchor: {
          id: parsed.id,
          status: parsed.status,
          updatedAt: (parsed.updatedAt as string | number | null | undefined) ?? null,
          sequence: seq
        }
      };
    }
    if (parsed.k === "e") {
      return {
        kind: "event",
        anchor: {
          id: parsed.id,
          status: parsed.status,
          at: (parsed.at as string | number | null | undefined) ?? null,
          sequence: seq
        }
      };
    }
    return null;
  } catch {
    return null;
  }
}

function resolveCursorStartIndex<T extends MixedStatusRecord | MixedStatusEvent>(
  sorted: readonly T[],
  cursor: string | undefined,
  kind: "record" | "event",
  comparator: (a: T, b: T) => number
): number {
  if (!cursor) return 0;
  if (cursor.startsWith(KEYSET_PREFIX)) {
    const decoded = decodeMixedStatusKeysetCursor(cursor);
    if (!decoded || decoded.kind !== kind) return 0;
    const byId = sorted.findIndex((item) => item.id === decoded.anchor.id);
    if (byId !== -1) return byId + 1;
    const resume = sorted.findIndex((item) => comparator(item, decoded.anchor as T) > 0);
    return resume === -1 ? sorted.length : resume;
  }
  const cursorIndex = sorted.findIndex((item) => item.id === cursor);
  return cursorIndex !== -1 ? cursorIndex + 1 : 0;
}

export function pageMixedStatusRecords<T extends MixedStatusRecord>(
  records: readonly T[],
  options?: KeysetPageOptions<T>
): KeysetPageResult<T> {
  const sorted = sortMixedStatusRecords(records, options);
  const limit = normalizeLimit(options?.limit);
  const startIndex = resolveCursorStartIndex(sorted, options?.cursor, "record", compareMixedStatusRecords);

  const items = sorted.slice(startIndex, startIndex + limit);
  const nextCursor =
    items.length > 0 && startIndex + items.length < sorted.length
      ? items[items.length - 1].id
      : undefined;

  return {
    items,
    total: sorted.length,
    nextCursor,
    hasMore: nextCursor !== undefined
  };
}

export function pageMixedStatusEvents<T extends MixedStatusEvent>(
  events: readonly T[],
  options?: KeysetPageOptions<T>
): KeysetPageResult<T> {
  const sorted = sortMixedStatusEvents(events, options);
  const limit = normalizeLimit(options?.limit);
  const startIndex = resolveCursorStartIndex(sorted, options?.cursor, "event", compareMixedStatusEvents);

  const items = sorted.slice(startIndex, startIndex + limit);
  const nextCursor =
    items.length > 0 && startIndex + items.length < sorted.length
      ? items[items.length - 1].id
      : undefined;

  return {
    items,
    total: sorted.length,
    nextCursor,
    hasMore: nextCursor !== undefined
  };
}

function validateMixedStatusItems<T extends { readonly id: string; readonly status: string }>(
  items: readonly T[]
): string[] {
  if (!Array.isArray(items)) return ["items must be an array"];
  const problems: string[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item.id !== "string" || item.id.trim() === "") {
      problems.push(`item at index ${i} must have a non-empty id`);
      continue;
    }
    if (seenIds.has(item.id)) {
      problems.push(`duplicate id "${item.id}"`);
    }
    seenIds.add(item.id);
    if (typeof item.status !== "string" || item.status.trim() === "") {
      problems.push(`item "${item.id}" must have a non-empty status`);
    }
  }
  return problems;
}

/**
 * Authorized deterministic sort for mixed-status record lists.
 * Authorization and visibility filtering occur before ordering.
 */
export function sortAuthorizedMixedStatusRecords<T extends MixedStatusRecord>(
  auth: AuthContext,
  records: readonly T[],
  options: AuthorizedMixedStatusOptions<T> = {}
): Result<T[], MixedStatusErrorCode, readonly string[]> {
  const permission = options.requiredPermission ?? "admin:health";
  if (!hasPermission(auth.role, permission)) {
    return err("permission_denied");
  }
  const problems = validateMixedStatusItems(records);
  if (problems.length > 0) {
    return err("invalid_records", problems);
  }
  const filtered = records.filter((item) => {
    if (options.canView && !options.canView(auth, item)) return false;
    if (options.isVisible && !options.isVisible(item)) return false;
    return true;
  });
  return ok([...filtered].sort(compareMixedStatusRecords));
}

/**
 * Authorized deterministic sort for mixed-status event streams.
 */
export function sortAuthorizedMixedStatusEvents<T extends MixedStatusEvent>(
  auth: AuthContext,
  events: readonly T[],
  options: AuthorizedMixedStatusOptions<T> = {}
): Result<T[], MixedStatusErrorCode, readonly string[]> {
  const permission = options.requiredPermission ?? "admin:health";
  if (!hasPermission(auth.role, permission)) {
    return err("permission_denied");
  }
  const problems = validateMixedStatusItems(events);
  if (problems.length > 0) {
    return err("invalid_records", problems);
  }
  const filtered = events.filter((item) => {
    if (options.canView && !options.canView(auth, item)) return false;
    if (options.isVisible && !options.isVisible(item)) return false;
    return true;
  });
  return ok([...filtered].sort(compareMixedStatusEvents));
}

/**
 * Authorized keyset pagination over mixed-status records.
 * Emits resilient `ms1:` keyset cursors by default so deletions/mutations
 * between pages or retries resume cleanly without duplicates or skips.
 */
export function pageAuthorizedMixedStatusRecords<T extends MixedStatusRecord>(
  auth: AuthContext,
  records: readonly T[],
  options: AuthorizedKeysetPageOptions<T> = {}
): Result<KeysetPageResult<T>, MixedStatusErrorCode, readonly string[]> {
  const permission = options.requiredPermission ?? "admin:health";
  if (!hasPermission(auth.role, permission)) {
    return err("permission_denied");
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > MAX_PAGE_LIMIT)
  ) {
    return err("invalid_pagination", [`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`]);
  }
  if (options.cursor !== undefined && options.cursor.startsWith(KEYSET_PREFIX)) {
    const decoded = decodeMixedStatusKeysetCursor(options.cursor);
    if (!decoded || decoded.kind !== "record") {
      return err("invalid_cursor", ["malformed record keyset cursor"]);
    }
  } else if (options.cursor !== undefined && options.cursor.trim() === "") {
    return err("invalid_cursor", ["cursor must not be empty"]);
  }

  const sortedResult = sortAuthorizedMixedStatusRecords(auth, records, options);
  if (!sortedResult.ok) return sortedResult;

  const sorted = sortedResult.value;
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
  const startIndex = resolveCursorStartIndex(sorted, options.cursor, "record", compareMixedStatusRecords);
  const items = sorted.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + items.length < sorted.length;
  const last = items[items.length - 1];
  const nextCursor =
    hasMore && last
      ? options.includeKeysetCursor === false
        ? last.id
        : encodeMixedStatusKeysetCursor(last)
      : undefined;

  return ok({
    items,
    total: sorted.length,
    nextCursor,
    hasMore
  });
}

/**
 * Deterministically merges two mixed-status record lists without mutating either input.
 * Useful during retry recovery when reconciling stale and refreshed snapshots.
 */
export function mergeMixedStatusRecords<T extends MixedStatusRecord>(
  existing: readonly T[],
  incoming: readonly T[],
  options: MergeMixedStatusOptions<T> = {}
): T[] {
  const mode = options.onConflict ?? "keep_better_rank";
  const byId = new Map<string, T>();

  for (const item of existing) {
    if (options.isVisible && !options.isVisible(item)) continue;
    byId.set(item.id, item);
  }

  for (const item of incoming) {
    if (options.isVisible && !options.isVisible(item)) continue;
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, item);
      continue;
    }
    if (mode === "prefer_incoming") {
      byId.set(item.id, item);
    } else if (mode === "prefer_existing") {
      continue;
    } else {
      // keep_better_rank: prefer the record that ranks earlier (more actionable or newer),
      // breaking exact ties in favor of incoming.
      const cmp = compareMixedStatusRecords(item, prev);
      if (cmp <= 0) {
        byId.set(item.id, item);
      }
    }
  }

  return [...byId.values()].sort(compareMixedStatusRecords);
}

export function verifyDeterministicOrdering<T extends MixedStatusRecord | MixedStatusEvent>(
  items: readonly T[],
  kind: "record" | "event"
): DeterministicOrderingVerification {
  const violations: string[] = [];
  let inversions = 0;
  const comparator =
    kind === "record"
      ? (a: T, b: T) => compareMixedStatusRecords(a as MixedStatusRecord, b as MixedStatusRecord)
      : (a: T, b: T) => compareMixedStatusEvents(a as MixedStatusEvent, b as MixedStatusEvent);

  for (let i = 0; i < items.length - 1; i++) {
    const a = items[i];
    const b = items[i + 1];
    const cmp = comparator(a, b);
    if (cmp > 0) {
      inversions += 1;
      violations.push(`Ordering violation between index ${i} ("${a.id}") and index ${i + 1} ("${b.id}")`);
    }
  }

  return {
    isDeterministic: inversions === 0,
    inversions,
    violations
  };
}
