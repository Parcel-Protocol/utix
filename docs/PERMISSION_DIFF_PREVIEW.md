# Permission-Diff Preview (#511)

`PermissionDiffEngine` in `core/policy/permissionDiff.ts` shows what a role or policy change would do before it is applied. It never mutates state. `generateDiffReport` builds the report, `applyRolePolicyChange` applies a proposed change only when the report allows it, and `retryDiffReport` retries report generation.

## Report contents

| Field | Meaning |
| --- | --- |
| `roleDiffs` | Per role: added, removed, unchanged permissions, `netChange`, severity, escalation and revocation flags |
| `overallRiskLevel` | Highest severity across roles; `critical` if any gating reason exists |
| `recommendedAction` | `proceed`, `proceed_with_caution` (high), or `block` (critical) |
| `rollbackSnapshot` | The current permission mapping, to restore if the change is reverted |
| `executionPlan.allowApply` | `false` for critical changes unless `allowCriticalEscalations` is set |
| `warnings`, `gatingReasons` | Human-readable reasons for the risk level |

## Severity rules

- Granting `admin:recovery` or `admin:replay` is **critical**. A non-maintainer role that receives either one also adds a gating reason.
- Granting `admin:health` or `admin:metrics` is **high**.
- Granting any other permission is **medium**. Granting only `view:*` permissions is **low**.
- Removing every maintainer permission is **critical** (lockout risk), with a gating reason.
- Stripping a critical permission from the maintainer role is **high**.

## Normal path

1. Call `generateDiffReport(current, proposed, { caller })`.
2. Review `recommendedAction` and `affectedRolesCount`.
3. Call `applyRolePolicyChange` with the same inputs. It returns `newPermissions` and the `rollbackSnapshot`.

## Failure paths

| Code | When |
| --- | --- |
| `unauthorized` | `caller` is present and its role is not `maintainer` |
| `invalid_role_definition` | `proposed` is not an object, contains an unknown role, or a role's value is not an array |
| `invalid_permission` | A permission string is not in the known set |
| `empty_permissions` | `proposed` has no roles |
| `critical_escalation_blocked` | Returned by `applyRolePolicyChange` when `allowApply` is `false` |

## Retry path

`retryDiffReport(fn, maxRetries = 3)` calls `fn` up to `maxRetries + 1` times and returns `diff_retries_exhausted` when every call fails. It retries **every** error code, including deterministic ones such as `unauthorized` and `invalid_permission`. Retrying those cannot succeed, so callers should only wrap report generation that can fail transiently, such as one that reads permissions from a remote store. Changing this would also change the existing retry tests, so it is recorded here rather than altered.

## Authorization

- The `caller` option is optional. When it is omitted, the engine performs no authorization check. Callers that apply changes must always pass `caller`, which should be the maintainer context.
- Authorization is checked before validation, so an unauthorized caller learns nothing about the proposed shape.

## Edge cases

- A role missing from `current` is treated as having no permissions. Every permission it gains is an addition.
- A role missing from `proposed` is not in the proposed mapping. Its current permissions show as removals, and `applyRolePolicyChange` keeps its current permissions.
- Duplicate permissions in a proposed list are collapsed, because the diff compares sets.
- Passing `now` makes `generatedAt` and `reportId` deterministic for the timestamp part. `reportId` still includes a random suffix.

## Recovery

If an applied change must be reverted, restore `rollbackSnapshot` from the report that authorized the change. The snapshot is taken from `current`, so it is the state before the change.
