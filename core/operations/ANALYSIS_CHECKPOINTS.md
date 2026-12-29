# Durable analysis checkpoints (#598)

`runCheckpointedAnalysis` records a snapshot after each pure analysis stage.
The storage adapter uses localStorage with a revision compare-and-set, so a
page reload can resume at the first incomplete stage. Inputs and ordered stage
IDs are fingerprinted; changed inputs or a changed pipeline are rejected to
avoid mixing results from different analyses. Stages should return JSON-safe,
non-secret data because browser checkpoints persist as JSON.

Stage errors persist a failed checkpoint and return `analysis_stage_failed`.
Retrying with the same analysis ID/input/pipeline reruns that failed stage and
keeps earlier completed results. Corrupt storage returns
`analysis_checkpoint_corrupt`; clear that one checkpoint and restart analysis
from the original input. A stale writer receives `analysis_checkpoint_conflict`
and must reload the latest revision before retrying. Browser storage quota or
privacy errors are allowed to surface to the caller; the caller should offer a
fresh in-memory run and explain that it will not survive reload.

Resuming a stored analysis is guarded by `admin:recovery` or maintainer role.
Analysis checkpoints are read-only results: they do not authorize transaction
signing or submission. No existing operation or side-effect checkpoint format
changes. This API is additive; rollback consists of removing a consumer and
discarding its `utix:analysis-checkpoint:` entries. No migration is needed.
