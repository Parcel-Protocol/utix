/**
 * Operator pointer moves that interleave with a running replay. Every
 * interleaving is scripted through the source's `beforeRead` hook, so nothing
 * depends on timing.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { getAuditTrail } from "@/core/audit/audit";
import {
  createMemoryProjectionStore,
  promoteProjection,
  replayProjection,
  rollbackProjection,
  type ProjectionDefinition,
  type ProjectionStore,
  type ReplayEvent
} from "../index";
import { createReplayEvent, ScriptedEventLog, type ScriptedLogOptions } from "./deterministicHarness";

const maintainer = { role: "maintainer" as const, userId: "ops-1" };
const viewer = { role: "viewer" as const, userId: "viewer-1" };
const sleep = async () => {};

function counter(version: number): ProjectionDefinition<number> {
  return {
    name: "counter",
    version,
    eventVersions: { tick: 1 },
    initial: () => 0,
    apply: (state) => state + 1
  };
}

const events: readonly ReplayEvent[] = [1, 2, 3].map((sequence) => createReplayEvent(sequence, "tick", 1, {}));

function log(options: ScriptedLogOptions = {}) {
  return new ScriptedEventLog(events, options);
}

describe("replay with concurrent pointer moves", () => {
  let store: ProjectionStore;

  const run = (version: number, source: ScriptedEventLog, options = {}) =>
    replayProjection(counter(version), { source, store, auth: maintainer, sleep }, { promote: true, ...options });

  beforeEach(() => {
    getAuditTrail().reset();
    store = createMemoryProjectionStore();
  });

  it("records the version live at promotion time as the rollback target", async () => {
    await run(1, log());
    await run(2, log(), { promote: false });

    const result = await run(
      3,
      log({
        beforeRead: (index) => {
          if (index === 0) promoteProjection("counter", 2, { store, auth: maintainer });
        }
      })
    );

    expect(result.ok).toBe(true);
    expect(store.getActive("counter")).toEqual({ version: 3, previousVersion: 2 });
  });

  it("ignores a pointer move attempted by a viewer", async () => {
    await run(1, log());
    await run(2, log(), { promote: false });

    await run(
      3,
      log({
        beforeRead: (index) => {
          if (index === 0) promoteProjection("counter", 2, { store, auth: viewer });
        }
      })
    );

    expect(store.getActive("counter")).toEqual({ version: 3, previousVersion: 1 });
  });

  /** v1 is built and then superseded by v2, so it can be caught up and re-promoted. */
  async function supersededV1() {
    await run(1, log());
    await run(2, log());
    return new ScriptedEventLog([...events, createReplayEvent(4, "tick", 1, {})], {
      beforeRead: (index) => {
        if (index === 0) rollbackProjection("counter", { store, auth: maintainer });
      }
    });
  }

  it("never writes a partial build into a slot promoted mid-run", async () => {
    const source = await supersededV1();
    const seen: string[] = [];
    const observed: ProjectionStore = {
      ...store,
      putSlot: (slot) => {
        if (store.getActive("counter")?.version === slot.version) seen.push(slot.status);
        store.putSlot(slot);
      }
    };

    const result = await replayProjection(
      counter(1),
      { source, store: observed, auth: maintainer, sleep },
      { mode: "resume", batchSize: 1 }
    );

    expect(result.ok).toBe(true);
    expect(seen).toEqual(["ready"]);
    expect(store.getSlot("counter", 1)).toMatchObject({ state: 4, checkpoint: 4 });
  });

  it("keeps the promoted slot when the catch-up fails, and a retry completes it", async () => {
    await run(1, log());
    await run(2, log());
    const grown = [...events, createReplayEvent(4, "tick", 1, {})];
    const flaky = new ScriptedEventLog(grown, {
      beforeRead: (index) => {
        if (index === 0) rollbackProjection("counter", { store, auth: maintainer });
      },
      failures: { 1: 1 }
    });

    const failed = await run(1, flaky, { mode: "resume", batchSize: 3, maxRetries: 0, promote: false });

    expect(failed.ok).toBe(false);
    expect(store.getSlot("counter", 1)).toMatchObject({ state: 3, checkpoint: 3, status: "ready" });

    const retried = await run(1, new ScriptedEventLog(grown), { mode: "resume", promote: false });
    expect(retried.ok).toBe(true);
    expect(store.getSlot("counter", 1)).toMatchObject({ state: 4, status: "ready" });
  });
});
