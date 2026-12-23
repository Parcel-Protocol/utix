import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { err, type Result } from "@/core/result/result";
import {
  createOperationCancellationManager,
  type OperationCancellationManager,
  type OperationCancellationReport
} from "@/core/operations/cancellation";
import { POLICY_SIMULATION_PERMISSION } from "@/core/policy/maintainerSimulation";

export type SimulationJobError = "permission_denied" | "operation_cancelled" | "operation_failed";

/**
 * Binds policy simulation work to the shared cancellation lifecycle. Pass the
 * signal through chunked/remote work so cancellation can stop it cooperatively.
 */
export function runCancellableSimulation<T>(input: {
  readonly auth: AuthContext;
  readonly jobId: string;
  readonly ownerId?: string;
  readonly manager: OperationCancellationManager;
  readonly run: (signal: AbortSignal) => Promise<T>;
}): Promise<Result<T, SimulationJobError>> {
  if (!hasPermission(input.auth.role, POLICY_SIMULATION_PERMISSION)) return Promise.resolve(err("permission_denied"));
  input.manager.registerOperation(input.jobId, input.ownerId ?? input.auth.userId);
  return input.manager.runOperationWithCancellation(input.jobId, input.run);
}

export async function cancelSimulationJob(input: {
  readonly auth: AuthContext;
  readonly jobId: string;
  readonly ownerId?: string;
  readonly reason: string;
  readonly manager: OperationCancellationManager;
}): Promise<Result<OperationCancellationReport, "permission_denied" | "unknown_operation" | "already_completed" | "already_failed" | "cleanup_failed" | "not_cleanup_failed">> {
  return input.manager.cancelOperationAuthorized(input.auth, { id: input.jobId, ownerId: input.ownerId }, input.reason);
}

export function createSimulationJobManager(): OperationCancellationManager {
  return createOperationCancellationManager();
}
