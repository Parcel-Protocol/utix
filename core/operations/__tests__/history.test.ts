import { describe, expect, it } from "vitest";
import {
  DEFAULT_HISTORY_PAGE_SIZE,
  MAX_HISTORY_PAGE_SIZE,
  listOperationHistory,
  type OperationRecord,
  type OperationState,
  type OperationStorage
} from "@/core/operations";

function record(index: number, overrides: Partial<OperationRecord> = {}): OperationRecord {
  return {
    id: `op-${String(index).padStart(4, "0")}`,
    kind: "payment",
    state: "completed",
    steps: [],
    correlationId: `corr-${index}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    ...overrides
  };
}

function storageOf(records: OperationRecord[]): OperationStorage & { records: OperationRecord[] } {
  const store = {
    records,
    read: (id: string) => store.records.find((row) => row.id === id),
    write: (row: OperationRecord) => {
      store.records = [...store.records.filter((existing) => existing.id !== row.id), row];
    },
    remove: (id: string) => {
      store.records = store.records.filter((row) => row.id !== id);
    },
    list: () => store.records
  };
  return store;
}

const history = Array.from({ length: 250 }, (_, index) => record(index));

function walk(storage: OperationStorage, pageSize: number): string[] {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 1000; guard += 1) {
    const result = listOperationHistory(storage, { role: "maintainer", pageSize, cursor });
    if (!result.ok) throw new Error(result.code);
    seen.push(...result.value.items.map((item) => item.id));
    if (!result.value.nextCursor) return seen;
    cursor = result.value.nextCursor;
  }
  throw new Error("pagination did not end");
}

describe("bounded operation history", () => {
  it("returns the newest operations first, one bounded page at a time", () => {
    const result = listOperationHistory(storageOf(history), { role: "maintainer" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toHaveLength(DEFAULT_HISTORY_PAGE_SIZE);
    expect(result.value.items[0].id).toBe("op-0249");
    expect(result.value.hasMore).toBe(true);
    expect(result.value.nextCursor).not.toBeNull();
  });

  it("walks the whole history exactly once", () => {
    const seen = walk(storageOf(history), 40);
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    expect(seen[0]).toBe("op-0249");
    expect(seen.at(-1)).toBe("op-0000");
  });

  it("caps an oversized page and rejects a nonsensical one", () => {
    const capped = listOperationHistory(storageOf(history), { role: "maintainer", pageSize: 10_000 });
    expect(capped.ok && capped.value.items.length).toBe(MAX_HISTORY_PAGE_SIZE);
    expect(capped.ok && capped.value.pageSize).toBe(MAX_HISTORY_PAGE_SIZE);
    for (const pageSize of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(listOperationHistory(storageOf(history), { role: "maintainer", pageSize })).toMatchObject({
        ok: false,
        code: "invalid_page_size"
      });
    }
  });

  it("ends with no cursor on the last page", () => {
    const result = listOperationHistory(storageOf(history.slice(0, 3)), { role: "maintainer", pageSize: 5 });
    expect(result.ok && result.value.hasMore).toBe(false);
    expect(result.ok && result.value.nextCursor).toBeNull();
    expect(listOperationHistory(storageOf([]), { role: "maintainer" })).toMatchObject({
      ok: true,
      value: { items: [], hasMore: false, nextCursor: null }
    });
  });

  it("filters by state and kind before paging", () => {
    const mixed = history.map((row, index) =>
      index % 5 === 0 ? { ...row, state: "interrupted" as OperationState, kind: "refund" } : row
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = listOperationHistory(storageOf(mixed), {
        role: "maintainer", pageSize: 20, cursor, states: ["interrupted"], kind: "refund"
      });
      if (!result.ok) throw new Error(result.code);
      expect(result.value.items.every((item) => item.state === "interrupted")).toBe(true);
      seen.push(...result.value.items.map((item) => item.id));
      cursor = result.value.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(50);
  });

  describe("authorization", () => {
    it("refuses roles without admin:recovery", () => {
      for (const role of ["viewer", "service"] as const) {
        expect(listOperationHistory(storageOf(history), { role })).toEqual({
          ok: false,
          code: "permission_denied"
        });
      }
      expect(listOperationHistory(storageOf(history), { role: "nobody" as never })).toMatchObject({
        ok: false,
        code: "permission_denied"
      });
    });

    it("checks the role again on every page, so a demoted caller cannot keep paging", () => {
      const first = listOperationHistory(storageOf(history), { role: "maintainer", pageSize: 10 });
      if (!first.ok) throw new Error(first.code);
      const next = listOperationHistory(storageOf(history), {
        role: "viewer", pageSize: 10, cursor: first.value.nextCursor ?? undefined
      });
      expect(next).toEqual({ ok: false, code: "permission_denied" });
    });
  });

  describe("failure and retry", () => {
    it("rejects a cursor that was not issued by this module", () => {
      for (const cursor of ["", "garbage", "utix1:x:y"]) {
        expect(listOperationHistory(storageOf(history), { role: "maintainer", cursor })).toMatchObject({
          ok: false,
          code: "invalid_cursor"
        });
      }
    });

    it("reports a storage failure and succeeds on retry with the same cursor", () => {
      const storage = storageOf(history);
      const first = listOperationHistory(storage, { role: "maintainer", pageSize: 10 });
      if (!first.ok) throw new Error(first.code);
      const cursor = first.value.nextCursor ?? undefined;

      let failing = true;
      const flaky: OperationStorage = {
        ...storage,
        list: () => {
          if (failing) throw new Error("quota exceeded");
          return storage.list();
        }
      };
      expect(listOperationHistory(flaky, { role: "maintainer", pageSize: 10, cursor })).toEqual({
        ok: false,
        code: "storage_unavailable"
      });
      failing = false;
      const retried = listOperationHistory(flaky, { role: "maintainer", pageSize: 10, cursor });
      const expected = listOperationHistory(storage, { role: "maintainer", pageSize: 10, cursor });
      expect(retried).toEqual(expected);
      expect(retried.ok && retried.value.items[0].id).toBe("op-0239");
    });
  });

  describe("history that changes between pages", () => {
    it("neither repeats nor skips rows when newer operations arrive", () => {
      const storage = storageOf(history);
      const first = listOperationHistory(storage, { role: "maintainer", pageSize: 10 });
      if (!first.ok) throw new Error(first.code);
      storage.write(record(900));
      storage.write(record(901));
      const second = listOperationHistory(storage, {
        role: "maintainer", pageSize: 10, cursor: first.value.nextCursor ?? undefined
      });
      if (!second.ok) throw new Error(second.code);
      expect(second.value.items.map((item) => item.id)[0]).toBe("op-0239");
      const firstIds = new Set(first.value.items.map((item) => item.id));
      expect(second.value.items.some((item) => firstIds.has(item.id))).toBe(false);
    });

    it("carries on after the row a cursor points at was removed or updated", () => {
      const storage = storageOf(history);
      const first = listOperationHistory(storage, { role: "maintainer", pageSize: 10 });
      if (!first.ok) throw new Error(first.code);
      const anchor = first.value.items.at(-1)!.id;

      storage.remove(anchor);
      const afterRemoval = listOperationHistory(storage, {
        role: "maintainer", pageSize: 10, cursor: first.value.nextCursor ?? undefined
      });
      expect(afterRemoval.ok && afterRemoval.value.items[0].id).toBe("op-0239");

      // The anchor reappears with a later update: it moves to the top, not into the next page.
      storage.write(record(Number(anchor.slice(3)), { updatedAt: "2027-01-01T00:00:00.000Z" }));
      const afterUpdate = listOperationHistory(storage, {
        role: "maintainer", pageSize: 10, cursor: first.value.nextCursor ?? undefined
      });
      expect(afterUpdate.ok && afterUpdate.value.items[0].id).toBe("op-0239");
      expect(afterUpdate.ok && afterUpdate.value.items.some((item) => item.id === anchor)).toBe(false);
    });
  });
});
