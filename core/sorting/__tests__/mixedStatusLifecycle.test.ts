import { describe, expect, it } from "vitest";
import type { AuthContext } from "@/core/auth/middleware";
import {
  decodeMixedStatusKeysetCursor,
  encodeMixedStatusKeysetCursor,
  mergeMixedStatusRecords,
  pageAuthorizedMixedStatusRecords,
  pageMixedStatusRecords,
  sortAuthorizedMixedStatusEvents,
  sortAuthorizedMixedStatusRecords,
  verifyDeterministicOrdering,
  type MixedStatusRecord
} from "@/core/sorting";

const MAINTAINER: AuthContext = { role: "maintainer", userId: "maintainer:ada" };
const VIEWER: AuthContext = { role: "viewer", userId: "viewer:bob" };

interface ScopedRecord extends MixedStatusRecord {
  readonly tenant: string;
}

const DATASET: readonly ScopedRecord[] = [
  { id: "rec-fail-new", status: "failed", updatedAt: "2026-02-02T00:00:00Z", sequence: 5, tenant: "alpha" },
  { id: "rec-fail-old", status: "failed", updatedAt: "2026-02-01T00:00:00Z", sequence: 1, tenant: "beta" },
  { id: "rec-pend-1", status: "pending", updatedAt: "2026-02-03T00:00:00Z", sequence: 2, tenant: "alpha" },
  { id: "rec-run-1", status: "running", updatedAt: "2026-02-04T00:00:00Z", sequence: 3, tenant: "alpha" },
  { id: "rec-done-1", status: "completed", updatedAt: "2026-02-05T00:00:00Z", sequence: 4, tenant: "beta" }
];

describe("Issue #507: Deterministic mixed-status ordering lifecycle", () => {
  describe("normal path: keyset cursor encoding, pagination, and verification", () => {
    it("pages deterministically across mixed statuses with ms1 keyset cursors", () => {
      const page1 = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, { limit: 2 });
      expect(page1.ok).toBe(true);
      if (!page1.ok) return;

      expect(page1.value.items.map((r) => r.id)).toEqual(["rec-fail-new", "rec-fail-old"]);
      expect(page1.value.hasMore).toBe(true);
      expect(page1.value.nextCursor?.startsWith("ms1:")).toBe(true);

      const decoded = decodeMixedStatusKeysetCursor(page1.value.nextCursor);
      expect(decoded?.kind).toBe("record");
      expect(decoded?.anchor.id).toBe("rec-fail-old");

      const page2 = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, {
        limit: 2,
        cursor: page1.value.nextCursor
      });
      expect(page2.ok).toBe(true);
      if (!page2.ok) return;
      expect(page2.value.items.map((r) => r.id)).toEqual(["rec-pend-1", "rec-run-1"]);

      const combined = [...page1.value.items, ...page2.value.items];
      expect(verifyDeterministicOrdering(combined, "record").isDeterministic).toBe(true);
    });

    it("resumes cleanly via ms1 keyset cursor even when the anchor record is deleted", () => {
      const page1 = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, { limit: 2 });
      if (!page1.ok) throw new Error("setup failed");

      // Anchor record "rec-fail-old" is deleted before page 2 is fetched
      const afterDelete = DATASET.filter((r) => r.id !== "rec-fail-old");
      const page2 = pageMixedStatusRecords(afterDelete, {
        limit: 2,
        cursor: page1.value.nextCursor
      });
      expect(page2.items.map((r) => r.id)).toEqual(["rec-pend-1", "rec-run-1"]);
    });
  });

  describe("failure paths: invalid pagination, malformed cursors, and duplicate ids", () => {
    it("rejects out-of-range limits and malformed cursors before scanning", () => {
      const badLimit = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, { limit: 0 });
      expect(!badLimit.ok && badLimit.code).toBe("invalid_pagination");

      const badCursor = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, { cursor: "ms1:not-valid-base64!" });
      expect(!badCursor.ok && badCursor.code).toBe("invalid_cursor");

      const emptyCursor = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, { cursor: "   " });
      expect(!emptyCursor.ok && emptyCursor.code).toBe("invalid_cursor");
    });

    it("rejects lists containing duplicate or blank record ids", () => {
      const dupes = [
        { id: "dup-1", status: "failed" },
        { id: "dup-1", status: "pending" }
      ];
      const res = sortAuthorizedMixedStatusRecords(MAINTAINER, dupes);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("invalid_records");
        expect(res.detail).toContain('duplicate id "dup-1"');
      }
    });
  });

  describe("retry and recovery paths: deterministic replay and conflict-free merge", () => {
    it("produces identical pages on retry and merges refreshed snapshots deterministically", () => {
      const cursor = encodeMixedStatusKeysetCursor(DATASET[1]);
      const attempt1 = pageAuthorizedMixedStatusRecords(MAINTAINER, DATASET, { cursor, limit: 2 });
      const attempt2 = pageAuthorizedMixedStatusRecords(MAINTAINER, [...DATASET].reverse(), { cursor, limit: 2 });
      expect(attempt1).toEqual(attempt2);

      const stale = [
        { id: "r-1", status: "pending", updatedAt: "2026-02-01T00:00:00Z", sequence: 1 },
        { id: "r-2", status: "completed", updatedAt: "2026-02-01T00:00:00Z", sequence: 1 }
      ];
      const refreshed = [
        { id: "r-1", status: "failed", updatedAt: "2026-02-02T00:00:00Z", sequence: 2 },
        { id: "r-3", status: "interrupted", updatedAt: "2026-02-02T00:00:00Z", sequence: 1 }
      ];
      const merged = mergeMixedStatusRecords(stale, refreshed);
      expect(merged.map((r) => `${r.id}:${r.status}`)).toEqual([
        "r-1:failed",
        "r-3:interrupted",
        "r-2:completed"
      ]);
      // Inputs were never mutated
      expect(stale[0].status).toBe("pending");
    });
  });

  describe("authorization paths: role gating and per-record visibility", () => {
    it("denies callers lacking read permission and enforces canView before sorting", () => {
      const deniedRecords = sortAuthorizedMixedStatusRecords(VIEWER, DATASET);
      expect(!deniedRecords.ok && deniedRecords.code).toBe("permission_denied");

      const deniedEvents = sortAuthorizedMixedStatusEvents(VIEWER, [
        { id: "ev-1", status: "failed", at: 100 }
      ]);
      expect(!deniedEvents.ok && deniedEvents.code).toBe("permission_denied");

      const scoped = sortAuthorizedMixedStatusRecords(MAINTAINER, DATASET, {
        canView: (_auth, item) => item.tenant === "alpha"
      });
      expect(scoped.ok).toBe(true);
      if (scoped.ok) {
        expect(scoped.value.map((r) => r.id)).toEqual(["rec-fail-new", "rec-pend-1", "rec-run-1"]);
      }
    });
  });
});
