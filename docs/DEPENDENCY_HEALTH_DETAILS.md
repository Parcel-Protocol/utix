# Dependency-aware public health details

`GET /api/dependencies` returns the public status feed plus a dependency-aware `details` object.

## Details shape

- `details.dependencies`: public dependency status for each declared dependency (`horizon`, `soroban_rpc`).
- `details.capabilities`: public capability status derived from dependency signals. Each capability declares `requires` and optional `optional` dependency ids.

Dependency signals are fail-visible: missing or invalid probe signals are reported as `degraded` (never assumed healthy).

## Edge cases

- **Missing/invalid signal:** treated as degraded; capability status degrades/fails based on required dependencies.
- **Invalid capability graph:** rejected and the response falls back to raw dependency components only (fail closed).
- **Dependency outage:** required dependency `down` marks dependent capabilities as `major_outage`; optional dependency outage marks capability as `degraded`.
- **No private leakage:** URLs, tokens, diagnostics, and raw upstream errors are not included in the public response.

## Recovery / rollback

- **Probe failure/timeout:** dependency probe retries transient network errors within a bounded budget; if still failing, status becomes `down/degraded` and recovers automatically on the next successful probe.
- **Bad config/graph:** fix the graph or env config and redeploy; invalid graph falls back to raw dependency status.
- **Stuck degraded state:** verify upstream health, then re-probe; no data migration is required because status is derived from current signals.
