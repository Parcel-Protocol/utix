import { describe, expect, it } from "vitest";
import type { Result } from "@/core/result/result";
import { createBoundedCache } from "../bounded-cache";

const MAINTAINER = { role: "maintainer", userId: "maintainer:ada" } as const;
const VIEWER = { role: "viewer", userId: "viewer:bob" } as const;

describe("Issue #515: Bounded cache invalidation", () => {
  describe("normal path: cursor-resumable bounded sweeps and predicate invalidation", () => {
    it("sweeps expired entries across tail positions in bounded cursor chunks", () => {
      let now = 1_000;
      const cache = createBoundedCache<string>({ maxEntries: 10, ttlMs: 10_000, now: () => now });

      cache.set("k1", "v1", { ttlMs: 10_000 });
      cache.set("k2", "v2", { ttlMs: 10_000 });
      cache.set("k3", "v3", { ttlMs: 500 }); // shorter TTL sitting at the tail
      cache.set("k4", "v4", { ttlMs: 10_000 });

      now += 1_000;

      const chunk1 = cache.sweepExpiredBounded(2);
      expect(chunk1.examined).toBe(2);
      expect(chunk1.removed).toBe(0);
      expect(chunk1.hasMore).toBe(true);
      expect(chunk1.nextCursor).toBe("k2");

      const chunk2 = cache.sweepExpiredBounded(2, chunk1.nextCursor);
      expect(chunk2.examined).toBe(2);
      expect(chunk2.removed).toBe(1);
      expect(chunk2.hasMore).toBe(false);
      expect(cache.get("k3")).toEqual({ ok: false, code: "cache_miss" });
      expect(cache.get("k4")).toEqual({ ok: true, value: "v4" });
    });

    it("invalidates matching entries in bounded steps via invalidateWhereBounded", () => {
      const cache = createBoundedCache<string>({ maxEntries: 10, ttlMs: 10_000 });
      cache.set("acct:1", "a", { sourceEntityId: "tenant:x" });
      cache.set("acct:2", "b", { sourceEntityId: "tenant:y" });
      cache.set("acct:3", "c", { sourceEntityId: "tenant:x" });
      cache.set("acct:4", "d", { sourceEntityId: "tenant:y" });

      const step1 = cache.invalidateWhereBounded(
        (e) => e.sourceEntityId === "tenant:x",
        { maxScan: 2 }
      );
      expect(step1.examined).toBe(2);
      expect(step1.invalidatedKeys).toEqual(["acct:1"]);
      expect(step1.hasMore).toBe(true);

      const step2 = cache.invalidateWhereBounded(
        (e) => e.sourceEntityId === "tenant:x",
        { maxScan: 2, cursor: step1.nextCursor }
      );
      expect(step2.invalidatedKeys).toEqual(["acct:3"]);
      expect(step2.hasMore).toBe(false);
      expect(cache.stats().size).toBe(2);
    });
  });

  describe("failure paths: invalid bounds and dry-run isolation", () => {
    it("rejects empty key lists, missing reasons, and oversized batches", () => {
      const cache = createBoundedCache<string>({ maxEntries: 10, ttlMs: 10_000 });
      expect(cache.invalidateBatchAuthorized(MAINTAINER, { keys: [], reason: "test" })).toEqual({
        ok: false,
        code: "cache_invalid_bound"
      });
      expect(cache.invalidateBatchAuthorized(MAINTAINER, { keys: ["a"], reason: "  " })).toEqual({
        ok: false,
        code: "cache_invalid_bound"
      });
      expect(
        cache.invalidateBatchAuthorized(MAINTAINER, {
          keys: ["a", "b", "c"],
          maxKeys: 2,
          reason: "too large"
        })
      ).toEqual({ ok: false, code: "cache_invalid_bound" });
      expect(() => cache.sweepExpiredBounded(0)).toThrow(RangeError);
    });

    it("previews dryRun batch invalidation without mutating cache entries", () => {
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 10_000 });
      cache.set("k1", "v1");
      cache.set("k2", "v2");

      const preview = cache.invalidateBatchAuthorized(MAINTAINER, {
        keys: ["k1", "missing"],
        reason: "dry run check",
        dryRun: true
      });
      expect(preview.ok).toBe(true);
      if (!preview.ok) return;
      expect(preview.value.dryRun).toBe(true);
      expect(preview.value.removed).toBe(0);
      expect(preview.value.invalidatedKeys).toEqual(["k1"]);
      expect(cache.get("k1")).toEqual({ ok: true, value: "v1" });
    });
  });

  describe("retry and rollback paths", () => {
    it("is idempotent on retry and supports rollback while preventing stale resurrection", () => {
      let now = 1_000;
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 5_000, now: () => now });
      cache.set("k1", "v1", { ledgerSequence: 10 });
      cache.set("k2", "v2", { ledgerSequence: 10 });

      const first = cache.invalidateBatchAuthorized(MAINTAINER, {
        keys: ["k1", "k1", "k2"],
        reason: "manual purge"
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.value.removed).toBe(2);

      // Retrying the same invalidation is a safe no-op
      const retry = cache.invalidateBatchAuthorized(MAINTAINER, {
        keys: ["k1", "k2"],
        reason: "manual purge"
      });
      expect(retry.ok && retry.value.removed).toBe(0);

      // Newer write lands for k2 before rollback
      cache.set("k2", "v2-newer", { ledgerSequence: 20 });

      // Rollback restores k1, does not overwrite k2's newer value
      expect(first.value.rollback()).toBe(1);
      expect(cache.get("k1")).toEqual({ ok: true, value: "v1" });
      expect(cache.get("k2")).toEqual({ ok: true, value: "v2-newer" });
    });
  });

  describe("authorization paths", () => {
    it("denies unauthorized callers on invalidateBatchAuthorized", () => {
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 5_000 });
      cache.set("k1", "v1");
      const res = cache.invalidateBatchAuthorized(VIEWER, {
        keys: ["k1"],
        reason: "unauthorized attempt"
      });
      expect(res).toEqual({ ok: false, code: "cache_unauthorized" });
      expect(cache.get("k1")).toEqual({ ok: true, value: "v1" });
    });
  });
});

describe("Issue #566: O(maxScan) cursor-resilient bounded cache invalidation", () => {
  describe("normal path: cursor progression when cursor key is deleted mid-sweep", () => {
    it("advances sweepExpiredBounded without restarting when the chunk boundary key expires", () => {
      let now = 1_000;
      const cache = createBoundedCache<string>({ maxEntries: 10, ttlMs: 10_000, now: () => now });
      cache.set("k1", "v1", { ttlMs: 10_000 });
      cache.set("k2", "v2", { ttlMs: 500 }); // boundary key that gets removed in chunk 1
      cache.set("k3", "v3", { ttlMs: 500 }); // tail key that must be reached in chunk 2
      cache.set("k4", "v4", { ttlMs: 10_000 });

      now += 1_000;

      const chunk1 = cache.sweepExpiredBounded(2);
      expect(chunk1.examined).toBe(2);
      expect(chunk1.removed).toBe(1);
      expect(chunk1.hasMore).toBe(true);
      expect(chunk1.nextCursor).toBe("k2");

      // Resume using deleted cursor "k2" — must start at "k3", not restart at "k1".
      const chunk2 = cache.sweepExpiredBounded(2, chunk1.nextCursor);
      expect(chunk2.examined).toBe(2);
      expect(chunk2.removed).toBe(1);
      expect(chunk2.hasMore).toBe(false);
      expect(cache.snapshot().map((e) => e.key)).toEqual(["k1", "k4"]);
    });

    it("advances invalidateWhereBounded even when both cursor key and its immediate successor are dropped", () => {
      const cache = createBoundedCache<string>({ maxEntries: 10, ttlMs: 10_000 });
      cache.set("a1", "1", { sourceEntityId: "t1" });
      cache.set("a2", "2", { sourceEntityId: "t2" }); // boundary key removed in step 1
      cache.set("a3", "3", { sourceEntityId: "t1" }); // dropped externally before step 2
      cache.set("a4", "4", { sourceEntityId: "t2" });

      const step1 = cache.invalidateWhereBounded((e) => e.sourceEntityId === "t2", { maxScan: 2 });
      expect(step1.invalidatedKeys).toEqual(["a2"]);
      expect(step1.hasMore).toBe(true);

      // Drop the immediate successor ("a3") before resuming — bookmark must chain to "a4".
      expect(cache.invalidate("a3")).toBe(true);

      const step2 = cache.invalidateWhereBounded((e) => e.sourceEntityId === "t2", {
        maxScan: 2,
        cursor: step1.nextCursor
      });
      expect(step2.examined).toBe(1);
      expect(step2.invalidatedKeys).toEqual(["a4"]);
      expect(step2.hasMore).toBe(false);
      expect(cache.snapshot().map((e) => e.key)).toEqual(["a1"]);
    });

    it("does not skip tail entries when the cursor key is promoted to MRU tail between chunks", () => {
      let now = 1_000;
      const cache = createBoundedCache<string>({ maxEntries: 10, ttlMs: 10_000, now: () => now });
      cache.set("k1", "v1", { ttlMs: 10_000 });
      cache.set("k2", "v2", { ttlMs: 10_000 });
      cache.set("k3", "v3", { ttlMs: 500 }); // expired tail entry
      cache.set("k4", "v4", { ttlMs: 10_000 });

      now += 1_000;

      const chunk1 = cache.sweepExpiredBounded(2);
      expect(chunk1.nextCursor).toBe("k2");

      // Reading k2 promotes it to the MRU tail; chunk 2 must still resume at k3.
      expect(cache.get("k2")).toEqual({ ok: true, value: "v2" });

      const chunk2 = cache.sweepExpiredBounded(2, chunk1.nextCursor);
      expect(chunk2.removed).toBe(1);
      expect(cache.get("k3")).toEqual({ ok: false, code: "cache_miss" });
    });
  });

  describe("failure paths: blank keys and post-eviction stale ledger writes", () => {
    it("rejects blank keys inside invalidateBatchAuthorized", () => {
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 5_000 });
      expect(
        cache.invalidateBatchAuthorized(MAINTAINER, {
          keys: ["valid", "   "],
          reason: "bad key check"
        })
      ).toEqual({ ok: false, code: "cache_invalid_bound" });
    });

    it("blocks out-of-order writes behind an observed ledger head even after head-aware eviction", () => {
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 10_000 });
      cache.set("acct:G1", "seq-100", { ledgerSequence: 100 });
      expect(cache.get("acct:G1", { minLedgerSequence: 150 })).toEqual({ ok: false, code: "cache_stale" });

      // Stale out-of-order write from ledger 140 must still be refused.
      expect(cache.set("acct:G1", "seq-140", { ledgerSequence: 140 })).toEqual({
        ok: false,
        code: "cache_stale_write"
      });
      // Fresh write at or ahead of the observed head succeeds.
      expect(cache.set("acct:G1", "seq-150", { ledgerSequence: 150 })).toEqual({ ok: true, value: true });
    });
  });

  describe("retry and rollback paths: in-flight cancellation and high-water rollback guard", () => {
    it("cancels in-flight loads on invalidateBatchAuthorized even before any value is stored", async () => {
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 10_000 });
      let resolve!: (res: Result<string, never>) => void;
      const pending = cache.getOrLoad<never>(
        "acct:inflight",
        () => new Promise<Result<string, never>>((r) => { resolve = r; }),
        { ledgerSequence: 50, sourceEntityId: "G1" }
      );
      await Promise.resolve();

      const purged = cache.invalidateBatchAuthorized(MAINTAINER, {
        keys: ["acct:inflight"],
        reason: "cancel stale load"
      });
      expect(purged.ok).toBe(true);

      resolve({ ok: true, value: "stale-response" });
      await pending;
      expect(cache.get("acct:inflight")).toEqual({ ok: false, code: "cache_miss" });
    });

    it("never resurrects expired entries on rollback and makes repeated rollback idempotent", () => {
      let now = 1_000;
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 2_000, now: () => now });
      cache.set("k1", "v1", { ledgerSequence: 10 });
      cache.set("k2", "v2", { ledgerSequence: 10, ttlMs: 500 });

      const purged = cache.invalidateBatchAuthorized(MAINTAINER, {
        keys: ["k1", "k2"],
        reason: "emergency purge"
      });
      expect(purged.ok).toBe(true);
      if (!purged.ok) return;

      now += 1_000; // k2 is now expired; k1 is still live
      expect(purged.value.rollback()).toBe(1);
      expect(purged.value.rollback()).toBe(0); // idempotent second call
      expect(cache.get("k1")).toEqual({ ok: true, value: "v1" });
      expect(cache.get("k2")).toEqual({ ok: false, code: "cache_miss" });
    });
  });

  describe("authorization paths: in-flight isolation on denial", () => {
    it("does not cancel in-flight loads when an unauthorized actor calls invalidateBatchAuthorized", async () => {
      const cache = createBoundedCache<string>({ maxEntries: 5, ttlMs: 10_000 });
      let resolve!: (res: Result<string, never>) => void;
      const pending = cache.getOrLoad<never>(
        "acct:protected",
        () => new Promise<Result<string, never>>((r) => { resolve = r; })
      );
      await Promise.resolve();

      expect(
        cache.invalidateBatchAuthorized(VIEWER, { keys: ["acct:protected"], reason: "nope" })
      ).toEqual({ ok: false, code: "cache_unauthorized" });

      resolve({ ok: true, value: "stored-safely" });
      await pending;
      expect(cache.get("acct:protected")).toEqual({ ok: true, value: "stored-safely" });
    });
  });
});
