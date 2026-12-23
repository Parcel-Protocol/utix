import crypto from "node:crypto";
import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { err, ok, type Result } from "@/core/result/result";

export interface AnalysisStage<TInput = unknown, TOutput = unknown> {
  readonly id: string;
  readonly run: (input: TInput, previous: Readonly<Record<string, unknown>>) => Promise<TOutput> | TOutput;
}

export interface AnalysisCheckpoint<TInput = unknown> {
  readonly id: string;
  readonly fingerprint: string;
  readonly input: TInput;
  readonly stageIds: readonly string[];
  readonly completed: Readonly<Record<string, unknown>>;
  readonly nextStage: number;
  readonly status: "running" | "failed" | "completed";
  readonly failure?: { readonly stageId: string; readonly message: string };
  readonly revision: number;
  readonly updatedAt: string;
}

export interface AnalysisCheckpointStore {
  load(id: string): Promise<AnalysisCheckpoint | null>;
  save(checkpoint: AnalysisCheckpoint, expectedRevision: number | null): Promise<boolean>;
}

export function createMemoryAnalysisCheckpointStore(): AnalysisCheckpointStore {
  const rows = new Map<string, AnalysisCheckpoint>();
  return {
    async load(id) { return rows.get(id) ?? null; },
    async save(checkpoint, expectedRevision) {
      const current = rows.get(checkpoint.id);
      if ((current?.revision ?? null) !== expectedRevision) return false;
      rows.set(checkpoint.id, structuredClone(checkpoint));
      return true;
    }
  };
}

/** Durable browser adapter. Writes are atomic at the localStorage key level. */
export function createStorageAnalysisCheckpointStore(storage: Storage, prefix = "utix:analysis-checkpoint:"): AnalysisCheckpointStore {
  return {
    async load(id) {
      const raw = storage.getItem(`${prefix}${id}`);
      if (!raw) return null;
      const value: unknown = JSON.parse(raw);
      return isCheckpoint(value, id) ? value : null;
    },
    async save(checkpoint, expectedRevision) {
      const key = `${prefix}${checkpoint.id}`;
      const raw = storage.getItem(key);
      const current = raw ? JSON.parse(raw) as AnalysisCheckpoint : null;
      if ((current?.revision ?? null) !== expectedRevision) return false;
      storage.setItem(key, JSON.stringify(checkpoint));
      return true;
    }
  };
}

function isCheckpoint(value: unknown, id: string): value is AnalysisCheckpoint {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<AnalysisCheckpoint>;
  return row.id === id && typeof row.fingerprint === "string" && Array.isArray(row.stageIds) &&
    !!row.completed && typeof row.completed === "object" && Number.isInteger(row.nextStage) &&
    Number.isInteger(row.revision) && ["running", "failed", "completed"].includes(String(row.status));
}

function fingerprint(input: unknown, stages: readonly AnalysisStage[]): string {
  const stageIds = stages.map((stage) => stage.id);
  return crypto.createHash("sha256").update(JSON.stringify({ input, stageIds })).digest("hex");
}

export type AnalysisCheckpointError = "analysis_checkpoint_conflict" | "analysis_checkpoint_mismatch" | "analysis_checkpoint_corrupt" | "analysis_stage_failed" | "analysis_resume_unauthorized";

export async function runCheckpointedAnalysis<TInput>(options: {
  readonly id: string;
  readonly input: TInput;
  readonly stages: readonly AnalysisStage<TInput>[];
  readonly store: AnalysisCheckpointStore;
  readonly now?: () => number;
}): Promise<Result<{ checkpoint: AnalysisCheckpoint; resumed: boolean }, AnalysisCheckpointError>> {
  const { id, input, stages, store } = options;
  if (!id || !stages.length || stages.some((stage) => !stage.id) || new Set(stages.map((s) => s.id)).size !== stages.length) {
    throw new Error("Analysis id and unique stage ids are required.");
  }
  const now = () => new Date((options.now ?? Date.now)()).toISOString();
  const expectedFingerprint = fingerprint(input, stages);
  let checkpoint: AnalysisCheckpoint | null;
  try {
    checkpoint = await store.load(id);
  } catch {
    return err("analysis_checkpoint_corrupt");
  }
  const resumed = Boolean(checkpoint);
  if (checkpoint && (checkpoint.fingerprint !== expectedFingerprint || checkpoint.stageIds.length !== stages.length || checkpoint.stageIds.some((step, i) => step !== stages[i].id))) {
    return err("analysis_checkpoint_mismatch");
  }
  if (!checkpoint) {
    checkpoint = { id, fingerprint: expectedFingerprint, input, stageIds: stages.map((s) => s.id), completed: {}, nextStage: 0, status: "running", revision: 0, updatedAt: now() };
    if (!(await store.save(checkpoint, null))) return err("analysis_checkpoint_conflict");
  }
  if (checkpoint.status === "completed") return ok({ checkpoint, resumed: true });

  for (let i = checkpoint.nextStage; i < stages.length; i++) {
    const before = checkpoint;
    try {
      const output = await stages[i].run(input, before.completed);
      const completed = { ...before.completed, [stages[i].id]: output };
      const next: AnalysisCheckpoint = { ...before, completed, nextStage: i + 1, status: i + 1 === stages.length ? "completed" : "running", failure: undefined, revision: before.revision + 1, updatedAt: now() };
      if (!(await store.save(next, before.revision))) return err("analysis_checkpoint_conflict");
      checkpoint = next;
    } catch (cause) {
      const failed: AnalysisCheckpoint = { ...before, status: "failed", failure: { stageId: stages[i].id, message: cause instanceof Error ? cause.message : String(cause) }, revision: before.revision + 1, updatedAt: now() };
      if (!(await store.save(failed, before.revision))) return err("analysis_checkpoint_conflict");
      return err("analysis_stage_failed");
    }
  }
  return ok({ checkpoint, resumed });
}

export async function resumeCheckpointedAnalysisAuthorized<TInput>(auth: AuthContext, options: Parameters<typeof runCheckpointedAnalysis<TInput>>[0]): ReturnType<typeof runCheckpointedAnalysis<TInput>> {
  if (!hasPermission(auth.role, "admin:recovery") && auth.role !== "maintainer") return err("analysis_resume_unauthorized");
  return runCheckpointedAnalysis(options);
}
