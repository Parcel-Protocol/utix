import { describe, expect, it, vi } from "vitest";
import { createBoundedEnqueueGate, type BoundedEnqueueGate } from "@/core/workers/backpressure";
import { createWorkerFramework } from "@/core/workers/queue";

const OPERATION = "analytics.aggregate";

function setup(overflowPolicy: "reject" | "drop_oldest" = "reject", maxConcurrent = 1) {
  const gates: BoundedEnqueueGate[] = [];
  const framework = createWorkerFramework({}, { gates });
  const gate = createBoundedEnqueueGate(framework, { label: "analytics", maxConcurrent, overflowPolicy });
  gates.push(gate);
  const handler = vi.fn();
  framework.register(OPERATION, handler);
  return { framework, gate, handler };
}

describe("backpressure under retried and duplicate submissions", () => {
  it("replays an admitted submission while the gate is full", () => {
    const { framework } = setup();
    const input = { operation: OPERATION, idempotencyKey: "request-0001" };
    const first = framework.submit(input);
    const retry = framework.submit(input);

    expect(first.ok && retry.ok).toBe(true);
    if (!first.ok || !retry.ok) return;
    expect(retry.value.replayed).toBe(true);
    expect(retry.value.job.id).toBe(first.value.job.id);
  });

  it("releases the key of a refused submission so it can be retried", () => {
    const { framework } = setup();
    framework.submit({ operation: OPERATION, idempotencyKey: "request-0001" });
    const input = { operation: OPERATION, idempotencyKey: "request-0002" };

    expect(framework.submit(input).ok).toBe(false);
    framework.drainDueJobs();
    expect(framework.submit(input).ok).toBe(true);
  });

  it("does not evict or refuse for a duplicate dedupe key", () => {
    const { framework, gate } = setup("drop_oldest", 2);
    const oldest = gate.enqueue({ operation: OPERATION });
    const keyed = gate.enqueue({ operation: OPERATION, dedupeKey: "snapshot" });
    const duplicate = gate.enqueue({ operation: OPERATION, dedupeKey: "snapshot" });

    expect(oldest.ok && keyed.ok && duplicate.ok).toBe(true);
    if (!oldest.ok || !keyed.ok || !duplicate.ok) return;
    expect(duplicate.value.id).toBe(keyed.value.id);
    expect(framework.getById(oldest.value.id)?.status).toBe("queued");
    expect(gate.stats().evicted).toBe(0);
  });

  it("does not run a job evicted earlier in the same drain", async () => {
    const { framework, gate, handler } = setup("drop_oldest");
    framework.register("other.producer", () => {
      gate.enqueue({ operation: OPERATION, params: { generation: 2 } });
    });
    framework.enqueue({ operation: "other.producer" });
    const stale = framework.enqueue({ operation: OPERATION, params: { generation: 1 } });

    const summary = await framework.drain();

    expect(handler).not.toHaveBeenCalled();
    expect(framework.getById(stale.id)?.status).toBe("dead_lettered");
    expect(summary.ran).toBe(1);
  });

  it("keeps the limit when a viewer tries to raise it", () => {
    const { framework, gate } = setup();
    framework.submit({ operation: OPERATION, idempotencyKey: "request-0001" });

    expect(gate.adjustCapacity({ role: "viewer" }, 5, "retry_storm").ok).toBe(false);
    expect(framework.submit({ operation: OPERATION, idempotencyKey: "request-0002" }).ok).toBe(false);
  });
});
