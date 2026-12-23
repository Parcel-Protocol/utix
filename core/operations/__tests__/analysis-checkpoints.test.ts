import { describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/core/auth/middleware";
import { createMemoryAnalysisCheckpointStore, createStorageAnalysisCheckpointStore, resumeCheckpointedAnalysisAuthorized, runCheckpointedAnalysis, type AnalysisStage } from "@/core/operations";

const MAINTAINER: AuthContext = { role: "maintainer", userId: "analyst" };
const VIEWER: AuthContext = { role: "viewer", userId: "reader" };

describe("durable transaction analysis checkpoints (#598)", () => {
  it("persists each stage and returns completed output on retry without rerunning stages", async () => {
    const store = createMemoryAnalysisCheckpointStore();
    const first = vi.fn((input: { tx: string }) => ({ hash: input.tx }));
    const second = vi.fn((_input: { tx: string }, prior: Readonly<Record<string, unknown>>) => ({ summary: prior.decode }));
    const stages: AnalysisStage<{ tx: string }>[] = [{ id: "decode", run: first }, { id: "summarize", run: second }];
    const result = await runCheckpointedAnalysis({ id: "analysis-1", input: { tx: "abc" }, stages, store });
    expect(result.ok && result.value.checkpoint.status).toBe("completed");
    expect(result.ok && result.value.checkpoint.completed).toEqual({ decode: { hash: "abc" }, summarize: { summary: { hash: "abc" } } });
    const retry = await runCheckpointedAnalysis({ id: "analysis-1", input: { tx: "abc" }, stages, store });
    expect(retry.ok && retry.value.resumed).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("records failure and resumes at the failed stage on retry", async () => {
    const store = createMemoryAnalysisCheckpointStore();
    const decode = vi.fn(() => "decoded");
    const summarize = vi.fn().mockImplementationOnce(() => { throw new Error("temporary unavailable"); }).mockReturnValue("ok");
    const stages = [{ id: "decode", run: decode }, { id: "summarize", run: summarize }];
    const failed = await runCheckpointedAnalysis({ id: "analysis-2", input: "envelope", stages, store });
    expect(failed).toEqual({ ok: false, code: "analysis_stage_failed" });
    expect((await store.load("analysis-2"))?.failure).toEqual({ stageId: "summarize", message: "temporary unavailable" });
    const retried = await runCheckpointedAnalysis({ id: "analysis-2", input: "envelope", stages, store });
    expect(retried.ok && retried.value.checkpoint.status).toBe("completed");
    expect(decode).toHaveBeenCalledTimes(1);
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("rejects changed input or stage sequence rather than reusing stale checkpoints", async () => {
    const store = createMemoryAnalysisCheckpointStore();
    const stages = [{ id: "decode", run: () => "done" }];
    await runCheckpointedAnalysis({ id: "analysis-3", input: "one", stages, store });
    const mismatch = await runCheckpointedAnalysis({ id: "analysis-3", input: "two", stages, store });
    expect(mismatch).toEqual({ ok: false, code: "analysis_checkpoint_mismatch" });
  });

  it("guards durable resume with recovery authorization", async () => {
    const store = createMemoryAnalysisCheckpointStore();
    const run = vi.fn(() => "done");
    const options = { id: "analysis-4", input: "safe", stages: [{ id: "inspect", run }], store };
    expect(await resumeCheckpointedAnalysisAuthorized(VIEWER, options)).toEqual({ ok: false, code: "analysis_resume_unauthorized" });
    expect(run).not.toHaveBeenCalled();
    expect((await resumeCheckpointedAnalysisAuthorized(MAINTAINER, options)).ok).toBe(true);
  });

  it("uses storage persistence and reports compare-and-set conflicts", async () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); }, clear: () => values.clear(), key: (i: number) => [...values.keys()][i] ?? null, get length() { return values.size; } } as Storage;
    const store = createStorageAnalysisCheckpointStore(storage);
    const stages = [{ id: "decode", run: () => "done" }];
    expect((await runCheckpointedAnalysis({ id: "analysis-5", input: "x", stages, store })).ok).toBe(true);
    const record = await store.load("analysis-5");
    expect(record?.status).toBe("completed");
    expect(await store.save(record!, 0)).toBe(false);
  });
});
