/**
 * Bounded cache with explicit invalidation and stale detection (#270)
 *
 * A least-recently-used cache for projections of ledger state (Horizon and RPC
 * reads). It never grows past `maxEntries`, and it never serves a value that
 * the stale rules in `StaleProjectionDetector` would flag:
 *
 * - an entry older than its TTL is `cache_expired`;
 * - a write carrying an older ledger sequence than the entry it would replace
 *   is refused as `cache_stale_write`, so an out-of-order response cannot roll
 *   a projection back.
 *
 * Expired entries are dropped when they are read, so expiry costs nothing
 * until the key is touched again. `snapshot()` exposes the live entries in the
 * `CacheEntry` shape (stamped with `schemaVersion`), so the existing detector
 * reports schema skew, ledger drift and orphans for this cache as-is.
 *
 * Bounded invalidation and read-time stale detection (#411):
 *
 * - `get(key, { minLedgerSequence, maxAgeMs })` refuses an entry that is
 *   behind a known ledger head, or older than the caller can tolerate, as
 *   `cache_stale`, so a reader that knows the head never gets a projection
 *   from before it. An entry behind the head is evicted (the head only moves
 *   forward); one that is merely too old for this caller is kept for others.
 * - `invalidateEntity(id)` drops every projection of one primary record, and
 *   cancels its loads in flight, in O(k + loads in flight) through a secondary
 *   index instead of an O(n) scan.
 * - `sweepExpired(maxScan)` reclaims expired entries in bounded steps, so a
 *   periodic sweep never stalls the event loop on a large cache.
 * - `inspect()` runs `StaleProjectionDetector` over the live entries, and
 *   `evictStale(auth, …)` evicts what it flags: an operator action gated on
 *   `admin:recovery`, like `clear`.
 * - a ledger sequence must be a non-negative safe integer. `NaN` used to be
 *   stored, and since `x < NaN` is false it disabled the stale-write guard
 *   for that key.
 *
 * Complexity: `get`, `set`, `invalidate` and `getOrLoad` are O(1) — an intrusive
 * doubly-linked list indexed by `Map` keeps LRU order at `head`→`tail` and lets
 * cursor-resumable sweeps/invalidations seek in O(1) without copying all keys.
 * `invalidateEntity` is O(k_stored + k_inflight) via entity secondary indexes,
 * `sweepExpired(m)` and `sweepExpiredBounded(m, cursor)` are O(m) time and O(1)
 * auxiliary space, `invalidateWhereBounded(pred, { maxScan: m })` is O(m) time
 * and O(k) space (k ≤ m), and `invalidateWhere`, `clear`, `snapshot`, `inspect`
 * and `evictStale` are O(n). Total space is O(maxEntries + loads in flight).
 */

import { hasPermission } from "@/core/auth/types";
import type { AuthContext } from "@/core/auth/middleware";
import { err, ok, type Result } from "@/core/result/result";
import { emitTelemetry, newCorrelationId } from "@/core/telemetry/telemetry";
import { StaleProjectionDetector } from "./stale-detector";
import type { CacheEntry, InspectionContext, StaleInspectionReport } from "./types";

/**
 * `cache_stale` is only returned to a caller that passed `CacheReadOptions`,
 * so existing callers see exactly the two codes they always did.
 */
export type CacheReadErrorCode = "cache_miss" | "cache_expired" | "cache_stale";
export type CacheWriteErrorCode = "cache_stale_write";
export type CacheFlushErrorCode = "cache_unauthorized";
export type CacheInvalidationErrorCode = "cache_unauthorized" | "cache_invalid_bound";

export interface BoundedCacheOptions {
  /** Upper bound on stored entries; the least recently used one is evicted. */
  readonly maxEntries: number;
  /** Default time-to-live for an entry, in milliseconds. */
  readonly ttlMs: number;
  /** Stamped on every entry for `StaleProjectionDetector`. Defaults to 1. */
  readonly schemaVersion?: number;
  /** Telemetry label, e.g. `horizon.accounts`. */
  readonly name?: string;
  /** Injected clock. Defaults to the wall clock. */
  readonly now?: () => number;
}

export interface CacheWriteOptions {
  /** Overrides the cache-wide TTL for this entry. */
  readonly ttlMs?: number;
  /** Ledger the value was read at. Writes may not move it backwards. */
  readonly ledgerSequence?: number;
  /** Primary record this value projects, for orphan detection and `invalidateEntity`. */
  readonly sourceEntityId?: string;
}

/** Freshness a caller requires on top of the TTL (#411). */
export interface CacheReadOptions {
  /**
   * The ledger head the caller knows of. An entry read at an older ledger is
   * evicted and reported as `cache_stale`; an entry with no ledger sequence
   * cannot prove it is current, so it is `cache_stale` but kept.
   */
  readonly minLedgerSequence?: number;
  /** A tighter age limit than the TTL for this read; a too-old entry is kept for other readers. */
  readonly maxAgeMs?: number;
}

export type CacheLoadOptions = CacheWriteOptions & CacheReadOptions;

export interface SweepResult {
  readonly examined: number;
  readonly removed: number;
}

export interface BoundedSweepResult extends SweepResult {
  readonly nextCursor?: string;
  readonly hasMore: boolean;
}

export interface BoundedInvalidationOptions {
  readonly maxScan?: number;
  readonly cursor?: string;
}

export interface BoundedInvalidationResult {
  readonly examined: number;
  readonly removed: number;
  readonly invalidatedKeys: readonly string[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
}

export interface AuthorizedBatchInvalidationRequest {
  readonly keys: readonly string[];
  readonly reason: string;
  readonly maxKeys?: number;
  readonly dryRun?: boolean;
}

export interface AuthorizedBatchInvalidationResult {
  readonly dryRun: boolean;
  readonly removed: number;
  readonly invalidatedKeys: readonly string[];
  /** Restores entries removed by this call if they have not expired or been superseded. */
  readonly rollback: () => number;
}

export interface StaleEviction {
  readonly report: StaleInspectionReport;
  readonly evicted: readonly string[];
}

/** Context for `inspect`; the schema version and clock default to the cache's own. */
export type CacheInspectionContext = Omit<InspectionContext, "currentSchemaVersion" | "now"> & {
  readonly currentSchemaVersion?: number;
};

export interface CacheStats {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly invalidations: number;
  /** Entries dropped because their TTL ran out (on read or by `sweepExpired`). */
  readonly expirations: number;
  /** Reads refused as `cache_stale` (#411). */
  readonly staleReads: number;
}

export type CacheLoader<V, C extends string> = () => Promise<Result<V, C>>;

export interface BoundedCache<V> {
  get(key: string, read?: CacheReadOptions): Result<V, CacheReadErrorCode>;
  set(key: string, value: V, options?: CacheWriteOptions): Result<true, CacheWriteErrorCode>;
  /**
   * Returns the cached value or runs `load` once for every concurrent caller.
   * A completed load that cannot meet this caller's read bounds returns `cache_stale_write`.
   * A failed load is never cached, so the next call retries it. A load that
   * was invalidated while in flight returns its value but does not store it.
   */
  getOrLoad<C extends string>(
    key: string,
    load: CacheLoader<V, C>,
    options?: CacheLoadOptions
  ): Promise<Result<V, C | CacheWriteErrorCode>>;
  /** Drops one key and any load in flight for it. */
  invalidate(key: string): boolean;
  /** Drops every key the predicate selects and returns how many went. */
  invalidateWhere(predicate: (entry: CacheEntry<V>) => boolean): number;
  /** Drops every entry projecting `sourceEntityId`, and every load in flight for it. */
  invalidateEntity(sourceEntityId: string): number;
  /**
   * Examines at most `maxScan` entries, least recently used first, and drops
   * the expired ones. Call it on a timer to reclaim memory in bounded steps.
   */
  sweepExpired(maxScan?: number): SweepResult;
  /** Cursor-resumable bounded TTL sweep (`O(maxScan)` per call). */
  sweepExpiredBounded(maxScan?: number, cursor?: string): BoundedSweepResult;
  /** Cursor-resumable bounded predicate invalidation (`O(maxScan)` per call). */
  invalidateWhereBounded(
    predicate: (entry: CacheEntry<V>) => boolean,
    options?: BoundedInvalidationOptions
  ): BoundedInvalidationResult;
  /** Authorized, bounded batch invalidation with dry-run and rollback support. */
  invalidateBatchAuthorized(
    auth: AuthContext,
    request: AuthorizedBatchInvalidationRequest
  ): Result<AuthorizedBatchInvalidationResult, CacheInvalidationErrorCode>;
  /** Read-only stale report over the live entries (no eviction). */
  inspect(context?: CacheInspectionContext): StaleInspectionReport;
  /** Evicts every entry `inspect` flags. An operator action: requires `admin:recovery`. */
  evictStale(auth: AuthContext, reason: string, context?: CacheInspectionContext): Result<StaleEviction, CacheFlushErrorCode>;
  /** Drops everything. An operator action: requires `admin:recovery`. */
  clear(auth: AuthContext, reason: string): Result<number, CacheFlushErrorCode>;
  /** Live entries in the shape `StaleProjectionDetector.inspect` reads. */
  snapshot(): CacheEntry<V>[];
  stats(): CacheStats;
}

interface StoredEntry<V> {
  readonly value: V;
  readonly cachedAt: number;
  readonly ttlMs: number;
  readonly version: number;
  readonly ledgerSequence?: number;
  readonly sourceEntityId?: string;
}

function requirePositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer, received ${value}`);
  }
}

/** Ledger sequences (uint32 on the network) and age limits: anything else cannot be compared safely. */
function requireNonNegativeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, received ${value}`);
  }
}

interface CacheNode<V> {
  readonly key: string;
  entry: StoredEntry<V>;
  prev: CacheNode<V> | null;
  next: CacheNode<V> | null;
  live: boolean;
}

/** Stellar protocol ledger sequence ceiling (unsigned 32-bit integer). */
export const STELLAR_MAX_LEDGER_SEQUENCE = 0xffff_ffff;

/** Upper bound on cursor-resume bookmarks so auxiliary state stays strictly O(1). */
const MAX_CURSOR_BOOKMARKS = 64;

/** Default and ceiling for one `sweepExpired` call. */
export const DEFAULT_SWEEP_SCAN = 100;

export function createBoundedCache<V>(options: BoundedCacheOptions): BoundedCache<V> {
  const { maxEntries, ttlMs, schemaVersion = 1, name = "cache" } = options;
  requirePositiveInteger("maxEntries", maxEntries);
  requirePositiveInteger("ttlMs", ttlMs);
  requirePositiveInteger("schemaVersion", schemaVersion);
  const now = options.now ?? (() => Date.now());

  // Intrusive doubly-linked LRU list (`head` = LRU, `tail` = MRU) indexed by key
  // for O(1) LRU promotion, O(1) eviction, and O(1) cursor-resumable seeks.
  const nodes = new Map<string, CacheNode<V>>();
  let head: CacheNode<V> | null = null;
  let tail: CacheNode<V> | null = null;

  // Bounded bookmarks mapping a deleted cursor key -> next live key to visit,
  // preventing livelock when the last examined entry in a bounded chunk is removed.
  const cursorBookmarks = new Map<string, string>();
  const bookmarkTargets = new Map<string, Set<string>>();

  // Bounded LRU high-water ledger sequence per key evicted by a head-aware read,
  // preventing out-of-order Horizon/RPC responses from regressing ledger state.
  const observedLedgerHighWater = new Map<string, number>();

  // The promise identity is the load's token: a load may only store its value
  // while it is still the registered load for its key.
  const inflight = new Map<string, Promise<Result<V, string>>>();
  // Secondary index for `invalidateEntity`: source entity id → keys projecting it.
  const bySource = new Map<string, Set<string>>();
  // The entity a load in flight will project, plus reverse index so
  // `invalidateEntity` cancels entity loads in O(k_inflight) rather than O(all inflight).
  const inflightSource = new Map<string, { readonly run: Promise<unknown>; readonly id: string }>();
  const inflightBySource = new Map<string, Set<string>>();
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let invalidations = 0;
  let expirations = 0;
  let staleReads = 0;

  function unlinkBookmark(cursorKey: string): void {
    const targetKey = cursorBookmarks.get(cursorKey);
    if (targetKey === undefined) return;
    cursorBookmarks.delete(cursorKey);
    const reverse = bookmarkTargets.get(targetKey);
    if (reverse) {
      reverse.delete(cursorKey);
      if (reverse.size === 0) bookmarkTargets.delete(targetKey);
    }
  }

  function setCursorBookmark(cursorKey: string, targetKey: string): void {
    unlinkBookmark(cursorKey);
    if (cursorBookmarks.size >= MAX_CURSOR_BOOKMARKS) {
      const oldest = cursorBookmarks.keys().next().value as string | undefined;
      if (oldest !== undefined) unlinkBookmark(oldest);
    }
    cursorBookmarks.set(cursorKey, targetKey);
    let reverse = bookmarkTargets.get(targetKey);
    if (!reverse) bookmarkTargets.set(targetKey, (reverse = new Set()));
    reverse.add(cursorKey);
  }

  function advanceBookmarksTargeting(removedNode: CacheNode<V>): void {
    const cursors = bookmarkTargets.get(removedNode.key);
    if (!cursors) return;
    bookmarkTargets.delete(removedNode.key);
    const replacementKey = removedNode.next?.key;
    for (const cursorKey of cursors) {
      if (replacementKey !== undefined) {
        cursorBookmarks.set(cursorKey, replacementKey);
        let reverse = bookmarkTargets.get(replacementKey);
        if (!reverse) bookmarkTargets.set(replacementKey, (reverse = new Set()));
        reverse.add(cursorKey);
      } else {
        cursorBookmarks.delete(cursorKey);
      }
    }
  }

  function recordLedgerHighWater(key: string, sequence: number): void {
    const existing = observedLedgerHighWater.get(key);
    const nextSeq = existing !== undefined ? Math.max(existing, sequence) : sequence;
    observedLedgerHighWater.delete(key);
    observedLedgerHighWater.set(key, nextSeq);
    if (observedLedgerHighWater.size > maxEntries) {
      const oldest = observedLedgerHighWater.keys().next().value as string | undefined;
      if (oldest !== undefined) observedLedgerHighWater.delete(oldest);
    }
  }

  function clearInflightKey(key: string): void {
    inflight.delete(key);
    const link = inflightSource.get(key);
    if (link) {
      inflightSource.delete(key);
      const keys = inflightBySource.get(link.id);
      keys?.delete(key);
      if (keys?.size === 0) inflightBySource.delete(link.id);
    }
  }

  function appendTail(node: CacheNode<V>): void {
    node.prev = tail;
    node.next = null;
    if (tail) {
      tail.next = node;
    } else {
      head = node;
    }
    tail = node;
  }

  function unlinkNode(node: CacheNode<V>): void {
    if (node.prev) {
      node.prev.next = node.next;
    } else {
      head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else {
      tail = node.prev;
    }
    node.prev = null;
    node.next = null;
  }

  function moveToTail(node: CacheNode<V>): void {
    if (node === tail) return;
    unlinkNode(node);
    appendTail(node);
  }

  /** Removes a stored entry and its index link. Every removal goes through here. */
  function drop(key: string): boolean {
    const node = nodes.get(key);
    if (!node) return false;
    advanceBookmarksTargeting(node);
    unlinkNode(node);
    node.live = false;
    nodes.delete(key);
    if (node.entry.sourceEntityId !== undefined) {
      const keys = bySource.get(node.entry.sourceEntityId);
      keys?.delete(key);
      if (keys?.size === 0) bySource.delete(node.entry.sourceEntityId);
    }
    return true;
  }

  function store(key: string, entry: StoredEntry<V>): void {
    drop(key);
    const node: CacheNode<V> = { key, entry, prev: null, next: null, live: true };
    nodes.set(key, node);
    appendTail(node);
    if (entry.sourceEntityId !== undefined) {
      let keys = bySource.get(entry.sourceEntityId);
      if (!keys) bySource.set(entry.sourceEntityId, (keys = new Set()));
      keys.add(key);
    }
  }

  function resolveStartNode(cursor: string | undefined): CacheNode<V> | null {
    if (cursor === undefined) return head;
    const bookmarkedKey = cursorBookmarks.get(cursor);
    if (bookmarkedKey !== undefined) {
      unlinkBookmark(cursor);
      return nodes.get(bookmarkedKey) ?? null;
    }
    const direct = nodes.get(cursor);
    if (direct) return direct.next;
    return head;
  }

  /** Same boundary as `StaleProjectionDetector`: stale once age exceeds the TTL. */
  function isExpired(entry: StoredEntry<V>, at: number): boolean {
    return at - entry.cachedAt > entry.ttlMs;
  }

  function toCacheEntry(key: string, entry: StoredEntry<V>): CacheEntry<V> {
    return {
      key,
      value: entry.value,
      cachedAt: entry.cachedAt,
      ttlMs: entry.ttlMs,
      version: entry.version,
      ledgerSequence: entry.ledgerSequence,
      sourceEntityId: entry.sourceEntityId
    };
  }

  function get(key: string, read: CacheReadOptions = {}): Result<V, CacheReadErrorCode> {
    if (read.minLedgerSequence !== undefined) requireNonNegativeInteger("minLedgerSequence", read.minLedgerSequence);
    if (read.maxAgeMs !== undefined) requireNonNegativeInteger("maxAgeMs", read.maxAgeMs);
    const node = nodes.get(key);
    if (!node) {
      misses += 1;
      return err("cache_miss");
    }
    const { entry } = node;
    const at = now();
    if (isExpired(entry, at)) {
      drop(key);
      misses += 1;
      expirations += 1;
      return err("cache_expired");
    }
    if (read.minLedgerSequence !== undefined) {
      if (entry.ledgerSequence === undefined) {
        misses += 1;
        staleReads += 1;
        return err("cache_stale");
      }
      if (entry.ledgerSequence < read.minLedgerSequence) {
        // Behind a head the caller has seen: stale for every reader from now on.
        recordLedgerHighWater(key, read.minLedgerSequence);
        drop(key);
        clearInflightKey(key);
        misses += 1;
        staleReads += 1;
        invalidations += 1;
        return err("cache_stale");
      }
    }
    if (read.maxAgeMs !== undefined && at - entry.cachedAt > read.maxAgeMs) {
      misses += 1;
      staleReads += 1;
      return err("cache_stale");
    }
    // Promote accessed node to MRU tail in O(1).
    moveToTail(node);
    hits += 1;
    return ok(entry.value);
  }

  function set(key: string, value: V, write: CacheWriteOptions = {}): Result<true, CacheWriteErrorCode> {
    // A NaN TTL would never expire (`age > NaN` is false), so it is refused like a bad bound.
    if (write.ttlMs !== undefined) requirePositiveInteger("ttlMs", write.ttlMs);
    // Likewise a NaN ledger sequence would disable the stale-write guard below for this key (#359).
    if (write.ledgerSequence !== undefined) requireNonNegativeInteger("ledgerSequence", write.ledgerSequence);
    const at = now();
    const current = nodes.get(key)?.entry;
    if (
      current &&
      !isExpired(current, at) &&
      current.ledgerSequence !== undefined &&
      write.ledgerSequence !== undefined &&
      write.ledgerSequence < current.ledgerSequence
    ) {
      return err("cache_stale_write");
    }
    if (write.ledgerSequence !== undefined) {
      const highWater = observedLedgerHighWater.get(key);
      if (highWater !== undefined) {
        if (write.ledgerSequence < highWater) {
          return err("cache_stale_write");
        }
        observedLedgerHighWater.delete(key);
      }
    }

    store(key, {
      value,
      cachedAt: at,
      ttlMs: write.ttlMs ?? ttlMs,
      version: schemaVersion,
      ledgerSequence: write.ledgerSequence,
      sourceEntityId: write.sourceEntityId
    });
    if (nodes.size > maxEntries && head) {
      drop(head.key);
      evictions += 1;
    }
    return ok(true);
  }

  async function getOrLoad<C extends string>(
    key: string,
    load: CacheLoader<V, C>,
    options: CacheLoadOptions = {}
  ): Promise<Result<V, C | CacheWriteErrorCode>> {
    const { minLedgerSequence, maxAgeMs, ...write } = options;
    const cached = get(key, { minLedgerSequence, maxAgeMs });
    if (cached.ok) return cached;

    const ensureFresh = (loaded: Result<V, C | CacheWriteErrorCode>): Result<V, C | CacheWriteErrorCode> => {
      if (!loaded.ok || (minLedgerSequence === undefined && maxAgeMs === undefined)) return loaded;
      // A shared load may have started under weaker bounds than this caller requires.
      const fresh = get(key, { minLedgerSequence, maxAgeMs });
      return fresh.ok ? fresh : err("cache_stale_write");
    };
    const pending = inflight.get(key) as Promise<Result<V, C | CacheWriteErrorCode>> | undefined;
    if (pending) return pending.then(ensureFresh);

    // `load` starts on the next microtask, so `run` is always assigned before
    // either callback compares against it — even when `load` throws at once.
    const run: Promise<Result<V, C | CacheWriteErrorCode>> = Promise.resolve()
      .then(load)
      .then((loaded) => {
        if (!loaded.ok || inflight.get(key) !== run) return loaded;
        const stored = set(key, loaded.value, write);
        return stored.ok ? loaded : stored;
      })
      .finally(() => {
        if (inflight.get(key) === run) {
          clearInflightKey(key);
        } else if (inflightSource.get(key)?.run === run) {
          const link = inflightSource.get(key)!;
          inflightSource.delete(key);
          const keys = inflightBySource.get(link.id);
          keys?.delete(key);
          if (keys?.size === 0) inflightBySource.delete(link.id);
        }
      });
    inflight.set(key, run);
    if (write.sourceEntityId !== undefined) {
      inflightSource.set(key, { run, id: write.sourceEntityId });
      let keys = inflightBySource.get(write.sourceEntityId);
      if (!keys) inflightBySource.set(write.sourceEntityId, (keys = new Set()));
      keys.add(key);
    }
    return run.then(ensureFresh);
  }

  function invalidate(key: string): boolean {
    clearInflightKey(key);
    const removed = drop(key);
    if (removed) invalidations += 1;
    return removed;
  }

  function invalidateWhere(predicate: (entry: CacheEntry<V>) => boolean): number {
    let removed = 0;
    // Snapshot live entries so a predicate that touches the cache cannot alter traversal.
    const items: Array<readonly [string, StoredEntry<V>]> = [];
    for (let cursor = head; cursor !== null; cursor = cursor.next) {
      items.push([cursor.key, cursor.entry]);
    }
    for (const [key, entry] of items) {
      if (predicate(toCacheEntry(key, entry))) {
        drop(key);
        clearInflightKey(key);
        removed += 1;
      }
    }
    invalidations += removed;
    return removed;
  }

  function invalidateEntity(sourceEntityId: string): number {
    const pendingKeys = inflightBySource.get(sourceEntityId);
    if (pendingKeys) {
      for (const key of Array.from(pendingKeys)) {
        const link = inflightSource.get(key);
        if (link && inflight.get(key) === link.run) {
          inflight.delete(key);
        }
        inflightSource.delete(key);
      }
      inflightBySource.delete(sourceEntityId);
    }
    const keys = bySource.get(sourceEntityId);
    if (!keys) return 0;
    let removed = 0;
    for (const key of Array.from(keys)) {
      clearInflightKey(key);
      if (drop(key)) removed += 1;
    }
    invalidations += removed;
    return removed;
  }

  function sweepExpired(maxScan: number = DEFAULT_SWEEP_SCAN): SweepResult {
    requirePositiveInteger("maxScan", maxScan);
    const at = now();
    let examined = 0;
    let removed = 0;
    // Walk from LRU head directly in O(maxScan) time and O(1) auxiliary space.
    let current = head;
    while (current !== null && examined < maxScan) {
      const next = current.next;
      examined += 1;
      if (isExpired(current.entry, at)) {
        drop(current.key);
        removed += 1;
      }
      current = next;
    }
    expirations += removed;
    return { examined, removed };
  }

  function sweepExpiredBounded(
    maxScan: number = DEFAULT_SWEEP_SCAN,
    cursor?: string
  ): BoundedSweepResult {
    requirePositiveInteger("maxScan", maxScan);
    const at = now();
    let current = resolveStartNode(cursor);
    let examined = 0;
    let removed = 0;
    let lastVisitedKey: string | undefined;

    while (current !== null && examined < maxScan) {
      const next = current.next;
      lastVisitedKey = current.key;
      examined += 1;
      if (isExpired(current.entry, at)) {
        drop(current.key);
        removed += 1;
      }
      current = next;
    }

    expirations += removed;
    const hasMore = current !== null && lastVisitedKey !== undefined;
    if (hasMore && lastVisitedKey !== undefined && current !== null) {
      // Bookmark unconditionally so neither deletion nor LRU promotion of
      // `lastVisitedKey` between chunks can skip or restart traversal.
      setCursorBookmark(lastVisitedKey, current.key);
    }
    return {
      examined,
      removed,
      nextCursor: hasMore ? lastVisitedKey : undefined,
      hasMore
    };
  }

  function invalidateWhereBounded(
    predicate: (entry: CacheEntry<V>) => boolean,
    options: BoundedInvalidationOptions = {}
  ): BoundedInvalidationResult {
    const maxScan = options.maxScan ?? DEFAULT_SWEEP_SCAN;
    requirePositiveInteger("maxScan", maxScan);
    let current = resolveStartNode(options.cursor);
    let examined = 0;
    let lastVisitedKey: string | undefined;
    const invalidatedKeys: string[] = [];

    while (current !== null && examined < maxScan) {
      const next = current.next;
      const key = current.key;
      const entry = current.entry;
      lastVisitedKey = key;
      examined += 1;
      if (predicate(toCacheEntry(key, entry))) {
        if (drop(key)) {
          invalidatedKeys.push(key);
        }
        clearInflightKey(key);
      }
      // If the predicate mutated the cache and removed `next`, advance safely.
      current = next !== null && next.live ? next : current.live ? current.next : null;
    }

    invalidations += invalidatedKeys.length;
    const hasMore = current !== null && lastVisitedKey !== undefined;
    if (hasMore && lastVisitedKey !== undefined && current !== null) {
      setCursorBookmark(lastVisitedKey, current.key);
    }
    return {
      examined,
      removed: invalidatedKeys.length,
      invalidatedKeys,
      nextCursor: hasMore ? lastVisitedKey : undefined,
      hasMore
    };
  }

  function invalidateBatchAuthorized(
    auth: AuthContext,
    request: AuthorizedBatchInvalidationRequest
  ): Result<AuthorizedBatchInvalidationResult, CacheInvalidationErrorCode> {
    const correlationId = newCorrelationId();
    if (!hasPermission(auth.role, "admin:recovery") && !hasPermission(auth.role, "admin:config")) {
      emitTelemetry({
        op: "cache.batch_invalidated",
        actorType: "user",
        result: "failure",
        correlationId,
        errorCode: "cache_unauthorized",
        payload: { cache: name, role: auth.role }
      });
      return err("cache_unauthorized");
    }

    const maxKeys = request.maxKeys ?? DEFAULT_SWEEP_SCAN;
    if (
      !Number.isSafeInteger(maxKeys) ||
      maxKeys < 1 ||
      maxKeys > 1000 ||
      !Array.isArray(request.keys) ||
      request.keys.length === 0 ||
      request.keys.length > maxKeys ||
      !request.reason?.trim() ||
      request.keys.some((k) => typeof k !== "string" || k.trim().length === 0)
    ) {
      return err("cache_invalid_bound");
    }

    const uniqueKeys = Array.from(new Set(request.keys));
    const captured = new Map<string, StoredEntry<V>>();
    const invalidatedKeys: string[] = [];

    for (const key of uniqueKeys) {
      if (!request.dryRun) {
        // Cancel any in-flight load for this key even when no stored entry exists yet.
        clearInflightKey(key);
      }
      const node = nodes.get(key);
      if (!node) continue;
      invalidatedKeys.push(key);
      if (!request.dryRun) {
        captured.set(key, node.entry);
        drop(key);
      }
    }

    if (!request.dryRun) {
      invalidations += invalidatedKeys.length;
    }

    emitTelemetry({
      op: "cache.batch_invalidated",
      actorType: "user",
      result: "success",
      correlationId,
      payload: {
        cache: name,
        role: auth.role,
        reason: request.reason,
        dryRun: Boolean(request.dryRun),
        requested: uniqueKeys.length,
        removed: request.dryRun ? 0 : invalidatedKeys.length
      }
    });

    const rollback = (): number => {
      if (request.dryRun || captured.size === 0) return 0;
      const restoreAt = now();
      let restored = 0;
      for (const [key, entry] of captured) {
        if (isExpired(entry, restoreAt)) continue;
        const highWater = observedLedgerHighWater.get(key);
        if (
          highWater !== undefined &&
          entry.ledgerSequence !== undefined &&
          entry.ledgerSequence < highWater
        ) {
          continue;
        }
        const current = nodes.get(key)?.entry;
        if (
          current &&
          current.ledgerSequence !== undefined &&
          entry.ledgerSequence !== undefined &&
          current.ledgerSequence > entry.ledgerSequence
        ) {
          continue;
        }
        if (!current) {
          store(key, entry);
          if (nodes.size > maxEntries && head) {
            drop(head.key);
            evictions += 1;
          }
          restored += 1;
        }
      }
      captured.clear();
      emitTelemetry({
        op: "cache.batch_rollback",
        actorType: "user",
        result: "success",
        correlationId,
        payload: { cache: name, role: auth.role, restored }
      });
      return restored;
    };

    return ok({
      dryRun: Boolean(request.dryRun),
      removed: request.dryRun ? 0 : invalidatedKeys.length,
      invalidatedKeys,
      rollback
    });
  }

  function inspect(context: CacheInspectionContext = {}): StaleInspectionReport {
    return StaleProjectionDetector.inspect(snapshot(), [], {
      ...context,
      currentSchemaVersion: context.currentSchemaVersion ?? schemaVersion,
      now: now()
    });
  }

  function evictStale(
    auth: AuthContext,
    reason: string,
    context: CacheInspectionContext = {}
  ): Result<StaleEviction, CacheFlushErrorCode> {
    const correlationId = newCorrelationId();
    if (!hasPermission(auth.role, "admin:recovery")) {
      emitTelemetry({
        op: "cache.stale_evicted",
        actorType: "user",
        result: "failure",
        correlationId,
        errorCode: "cache_unauthorized",
        payload: { cache: name, role: auth.role }
      });
      return err("cache_unauthorized");
    }

    const report = inspect(context);
    const evicted: string[] = [];
    for (const finding of report.findings) {
      clearInflightKey(finding.targetKey);
      if (drop(finding.targetKey)) evicted.push(finding.targetKey);
    }
    invalidations += evicted.length;
    emitTelemetry({
      op: "cache.stale_evicted",
      actorType: "user",
      result: "success",
      correlationId,
      payload: {
        cache: name,
        role: auth.role,
        reason,
        scanned: report.totalCachesScanned,
        evicted: evicted.length,
        reasons: Array.from(new Set(report.findings.map((finding) => finding.staleReason)))
      }
    });
    return ok({ report, evicted });
  }

  function clear(auth: AuthContext, reason: string): Result<number, CacheFlushErrorCode> {
    const correlationId = newCorrelationId();
    if (!hasPermission(auth.role, "admin:recovery")) {
      emitTelemetry({
        op: "cache.flushed",
        actorType: "user",
        result: "failure",
        correlationId,
        errorCode: "cache_unauthorized",
        payload: { cache: name, role: auth.role }
      });
      return err("cache_unauthorized");
    }

    const removed = nodes.size;
    nodes.clear();
    head = null;
    tail = null;
    cursorBookmarks.clear();
    bookmarkTargets.clear();
    observedLedgerHighWater.clear();
    bySource.clear();
    inflight.clear();
    inflightSource.clear();
    inflightBySource.clear();
    invalidations += removed;
    emitTelemetry({
      op: "cache.flushed",
      actorType: "user",
      result: "success",
      correlationId,
      payload: { cache: name, role: auth.role, removed, reason }
    });
    return ok(removed);
  }

  function snapshot(): CacheEntry<V>[] {
    const result: CacheEntry<V>[] = [];
    for (let cursor = head; cursor !== null; cursor = cursor.next) {
      result.push(toCacheEntry(cursor.key, cursor.entry));
    }
    return result;
  }

  function stats(): CacheStats {
    return { size: nodes.size, hits, misses, evictions, invalidations, expirations, staleReads };
  }

  return {
    get,
    set,
    getOrLoad,
    invalidate,
    invalidateWhere,
    invalidateEntity,
    sweepExpired,
    sweepExpiredBounded,
    invalidateWhereBounded,
    invalidateBatchAuthorized,
    inspect,
    evictStale,
    clear,
    snapshot,
    stats
  };
}
