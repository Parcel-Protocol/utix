import { describe, expect, it } from "vitest";
import type { AuthContext } from "@/core/auth/middleware";
import { cancelSimulationJob, createSimulationJobManager, runCancellableSimulation } from "@/core/policy/simulationJobs";

const MAINTAINER: AuthContext = { role: "maintainer", userId: "maintainer-1" };
const VIEWER: AuthContext = { role: "viewer", userId: "viewer-1" };

describe("cancellable policy simulation jobs (#597)", () => {
  it("runs and completes an authorized simulation job", async () => {
    const manager = createSimulationJobManager();
    const result = await runCancellableSimulation({ auth: MAINTAINER, jobId: "sim-ok", manager, run: async (signal) => ({ aborted: signal.aborted, records: 100 }) });
    expect(result).toEqual({ ok: true, value: { aborted: false, records: 100 } });
    expect(manager.getReport("sim-ok")?.status).toBe("completed");
  });

  it("propagates cancellation and discards a result returned after abort", async () => {
    const manager = createSimulationJobManager();
    let finish!: () => void;
    const running = runCancellableSimulation({ auth: MAINTAINER, jobId: "sim-cancel", manager, run: (signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { finish = () => resolve("stale report"); });
    }) });
    const cancelled = await cancelSimulationJob({ auth: MAINTAINER, jobId: "sim-cancel", reason: "User stopped simulation", manager });
    expect(cancelled.ok).toBe(true);
    finish();
    expect(await running).toEqual({ ok: false, code: "operation_cancelled" });
  });

  it("surfaces runner failure and permits a new job id for retry", async () => {
    const manager = createSimulationJobManager();
    const failed = await runCancellableSimulation({ auth: MAINTAINER, jobId: "sim-fail", manager, run: async () => { throw new Error("worker unavailable"); } });
    expect(failed).toEqual({ ok: false, code: "operation_failed" });
    const retried = await runCancellableSimulation({ auth: MAINTAINER, jobId: "sim-retry", manager, run: async () => "report" });
    expect(retried).toEqual({ ok: true, value: "report" });
  });

  it("rejects unauthorized start and cancel requests", async () => {
    const manager = createSimulationJobManager();
    const denied = await runCancellableSimulation({ auth: VIEWER, jobId: "sim-denied", manager, run: async () => "never" });
    expect(denied).toEqual({ ok: false, code: "permission_denied" });
    expect(await cancelSimulationJob({ auth: VIEWER, jobId: "sim-denied", ownerId: "someone-else", reason: "denied", manager })).toEqual({ ok: false, code: "permission_denied" });
  });
});
