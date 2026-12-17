# Issue coverage map: #519, #520, #521, #522

These four issues ask for features that already exist on `main`. This page maps each
issue's acceptance criteria to the code, docs and tests that cover them, so reviewers
can confirm the coverage without re-implementing it.

Each area covers the four paths named in the issues: normal, failure, retry and
authorization. Tests were read against the issue criteria; this page does not record a
test run.

## #522 Release readiness gate checks

- Code: `core/migration/release-readiness.ts`
- Docs: `docs/RELEASE_READINESS_GATE.md`, `docs/MIGRATION_RELEASE_GATE.md`, `docs/RELEASE_ROLLBACK_VERIFICATION.md`
- Tests: `core/migration/__tests__/releaseReadiness.test.ts`, `core/migration/__tests__/release-gate-evidence.test.ts`
- Paths: normal (compliant plan approved), failure (missing rollback notes, critical risk without `allowCriticalRisk`, empty plan), retry (transient probe failure recovers within budget; persistent failure is recorded), authorization (unauthorized roles denied; `release_manager` approved).
- Edge cases and rollback: documented in `docs/RELEASE_READINESS_GATE.md`.

## #521 Explainable risk scoring

- Code: `core/transfer-risk/policy.ts`, `core/transfer-risk/records.ts`, `core/transfer-risk/workflow.ts`
- Docs: `docs/EXPLAINABLE_RISK_SCORING.md`, `core/transfer-risk/README.md`
- Tests: `core/transfer-risk/__tests__/explainable-risk.test.ts`, `core/transfer-risk/__tests__/explainable-risk-actions.test.ts`
- Paths: normal (no signals, score 0, `allow`), failure (invalid context blocks without leaking thresholds), retry (`repeated_attempts` signal explained with its weight), authorization (privileged reviewers receive thresholds; other actors receive a sanitized assessment).

## #520 Contributor setup diagnostics

- Code: `core/diagnostics/diagnostics.ts`, `core/diagnostics/checks.ts`, `core/diagnostics/runner.ts`
- Docs: `docs/CONTRIBUTOR_DIAGNOSTICS_COMMAND.md`
- Tests: `core/diagnostics/__tests__/diagnostics.test.ts`, `core/diagnostics/__tests__/diagnostics-command.test.ts`, `core/diagnostics/__tests__/contributor-diagnostics-gate.test.ts`
- Paths: normal (all categories evaluated), failure (secret keys, malformed URLs and embedded credentials flagged), retry (options accept `maxAttempts` and `retryDelayMs` for transient failures; the test checks the options are accepted, not that a re-run changes the result), authorization (missing actor or missing `diagnostics:run` permission returns an authorization failure with no checks run).

## #519 Keyboard and async-status accessibility tests

- Code: `core/testing/keyboard-async-coverage.ts`, `core/testing/async-a11y.ts`
- Tests: `core/testing/__tests__/keyboard-async-coverage.test.ts`, `core/testing/__tests__/async-a11y.test.ts`
- Paths: normal (all four paths pass when helper contracts are met), failure (wrong announcement or role reported), retry (loading, error and success transitions required in order), authorization (missing keyboard evidence and lost focus reported; error announcements must be assertive).
