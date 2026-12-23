# Long-running policy simulation cancellation (#597)

Policy simulation jobs can run through `runCancellableSimulation`. The runner
receives an `AbortSignal` and should pass it to worker or network calls and
check it between bounded batches. `cancelSimulationJob` enforces the existing
policy simulation permission plus operation ownership/recovery authorization.
Cancellation wins even if a runner returns a report after abort, so stale
partial results are not presented as completed output.

Runner failures are reported as `operation_failed`; retry by creating a new
job ID after the worker or input issue is resolved. Cleanup hooks registered
with the underlying manager run in reverse order. Failed cleanup remains
visible as `cleanup_failed` and can be retried through the authorized manager
cleanup API; already successful hooks are skipped. A process crash loses the
in-memory job and cleanup state, so this wrapper is for cancellable previews,
not durable mutation workflows. Existing synchronous policy simulation APIs
and result formats are unchanged. Rollback requires no data migration: remove
the wrapper use and return to the existing synchronous call.
