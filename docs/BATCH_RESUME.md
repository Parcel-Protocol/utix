# Resuming a halted batch

`processBoundedBatch` with a `checkpointStore` saves a checkpoint after each
committed chunk. When the `halt` strategy stops a run, the checkpoint keeps the
position and counts of the last committed chunk. The returned summary still
reports what the halted run attempted.

To recover: fix the cause, then run again with the same job id, source and store.

Edge cases:

- The whole halted chunk runs again, including items that had succeeded, so
  `processItem` must be idempotent.
- With an array source, items need a string `id`; the resume position is found
  by id.
- A `completed` or `rolled_back` job is not run again.
