import { describe, expect, it } from "vitest";
import {
  buildVersionedProjectionAuthorized,
  checkProjectionCompatibility,
  createMemoryProjectionStore,
  createUpcasterRegistry,
  type DerivedProjectionSpec,
  type EventSource,
  type ReplayEvent
} from "@/core/replay";

const ev = (sequence: number, type: string, version: number, payload: unknown): ReplayEvent =>
  ({ id: `e${sequence}`, sequence, type, version, payload, occurredAt: "2026-12-01T00:00:00.000Z" });
const source = (events: readonly ReplayEvent[]): EventSource => ({
  read: async (after, limit) => events.filter((e) => e.sequence > after).slice(0, limit)
});

const upcasters = createUpcasterRegistry([
  { type: "paid", fromVersion: 1, upcast: (p) => ({ cents: Math.round(Number((p as { amount: string }).amount) * 100) }) }
]);
const spec: DerivedProjectionSpec<{ total: number }> = {
  name: "totals",
  version: 1,
  eventVersions: { paid: 2 },
  initial: () => ({ total: 0 }),
  apply: (s, e) => (e.type === "paid" ? { total: s.total + (e.payload as { cents: number }).cents } : s)
};
const MAINTAINER = { role: "maintainer" as const, userId: "ops" };

describe("versioned replay preflight (#499)", () => {
  it("normal: mixed v1/v2 log is compatible and replays through upcasters", async () => {
    const log = [ev(1, "paid", 1, { amount: "1.50" }), ev(2, "paid", 2, { cents: 25 })];
    const report = await checkProjectionCompatibility(spec, source(log), upcasters);
    expect(report).toMatchObject({ compatible: true, eventsScanned: 2, versionsSeen: { paid: [1, 2] } });
    const store = createMemoryProjectionStore();
    const built = await buildVersionedProjectionAuthorized(MAINTAINER, spec, { source: source(log), store, upcasters }, { promote: true });
    expect(built.ok && built.value.state).toEqual({ total: 175 });
  });

  it("failure: event newer than the projection blocks the rebuild and leaves the store untouched", async () => {
    const log = [ev(1, "paid", 3, { cents: 1 })];
    const store = createMemoryProjectionStore();
    const built = await buildVersionedProjectionAuthorized(MAINTAINER, spec, { source: source(log), store, upcasters });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.code).toBe("unsupported_event_version");
    expect(await store.getSlot("totals", 1)).toBeUndefined();
    expect(await store.getActive("totals")).toBeUndefined();
  });

  it("reports missing upcasters and throwing upcasters distinctly", async () => {
    const throwing = createUpcasterRegistry([{ type: "paid", fromVersion: 1, upcast: () => { throw new Error("bad"); } }]);
    const missing = await checkProjectionCompatibility(spec, source([ev(1, "paid", 1, {})]), createUpcasterRegistry());
    const threw = await checkProjectionCompatibility(spec, source([ev(1, "paid", 1, {})]), throwing);
    expect(missing.issues[0]?.reason).toBe("missing_upcaster");
    expect(threw.issues[0]?.reason).toBe("upcaster_threw");
  });

  it("undeclared types are ignored unless strict", async () => {
    const log = [ev(1, "other", 9, {})];
    expect((await checkProjectionCompatibility(spec, source(log), upcasters)).compatible).toBe(true);
    expect((await checkProjectionCompatibility(spec, source(log), upcasters, { strictTypes: true })).issues[0]?.reason).toBe("undeclared_type");
  });

  it("scan is bounded and flags truncation", async () => {
    const log = Array.from({ length: 50 }, (_, i) => ev(i + 1, "paid", 2, { cents: 1 }));
    const report = await checkProjectionCompatibility(spec, source(log), upcasters, { maxEvents: 10, batchSize: 3 });
    expect(report).toMatchObject({ eventsScanned: 10, truncated: true });
  });

  it("retry: after shipping the missing upcaster the same rebuild succeeds", async () => {
    const log = [ev(1, "paid", 1, { amount: "2" })];
    const store = createMemoryProjectionStore();
    const first = await buildVersionedProjectionAuthorized(MAINTAINER, spec, { source: source(log), store, upcasters: createUpcasterRegistry() });
    expect(first.ok).toBe(false);
    const second = await buildVersionedProjectionAuthorized(MAINTAINER, spec, { source: source(log), store, upcasters });
    expect(second.ok && second.value.state).toEqual({ total: 200 });
  });

  it("authorization: viewers are refused before the log is read", async () => {
    let reads = 0;
    const counted: EventSource = { read: async () => { reads++; return []; } };
    const result = await buildVersionedProjectionAuthorized({ role: "viewer" }, spec, { source: counted, store: createMemoryProjectionStore(), upcasters });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("replay_unauthorized");
    expect(reads).toBe(0);
  });
});
