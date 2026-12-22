# Bounded pagination for operation histories

Source: `core/operations/history.ts` (#587). Tests: `core/operations/__tests__/history.test.ts`.

`listOperationHistory(storage, query)` returns one page of operation records at a time instead of the whole of `storage.list()`. It is built on `core/pagination/cursor`, so cursors and their rules are the same as everywhere else in Utix.

## Contract

| Input | Meaning |
|---|---|
| `role` | Caller's role. Needs `admin:recovery`, as the operator dashboard does. |
| `pageSize` | 1 to `MAX_HISTORY_PAGE_SIZE` (100). Default `DEFAULT_HISTORY_PAGE_SIZE` (25). Larger values are capped, not rejected. |
| `cursor` | The `nextCursor` of the previous page. Leave out for the first page. |
| `states`, `kind` | Optional filters, applied before paging. |

The result is a `Result`. On success: `items` (newest update first, each with `id`, `kind`, `state`, `updatedAt` and the usual `summary`), `nextCursor` (`null` on the last page), `hasMore` and the `pageSize` actually used.

Order is `updatedAt` descending, then `id`, so it is total and does not change between requests.

## Failure and recovery

| Code | When | What to do |
|---|---|---|
| `permission_denied` | Role lacks `admin:recovery` (including an unknown role). | Nothing; do not retry. |
| `invalid_page_size` | `pageSize` is below 1, `NaN` or infinite. | Fix the caller. |
| `invalid_cursor` | The cursor was not issued by this module. | Start again from the first page. |
| `storage_unavailable` | `storage.list()` threw. Nothing was changed. | Retry the same request with the same cursor. |

The function only reads. There is nothing to roll back.

## Edge cases

- **Authorization is checked on every page.** A caller whose role is removed between pages is refused on the next request; a cursor is not a capability.
- **Records added while paging** (newer `updatedAt`) sort before the cursor and do not appear in later pages, so nothing is repeated.
- **The record a cursor points at is removed or updated.** Paging resumes at the first record ordered after it. A record that was updated moves to the top of the history and is not shown again.
- **Empty history, or a filter that matches nothing,** returns an empty page with `hasMore: false`.
- **`storage.list()` still reads every record.** The page bound limits what is sorted into the result, summarized and rendered, not the storage read. A storage adapter that can page natively is a follow-up; this function keeps the existing `OperationStorage` contract unchanged.

## Not covered by this change

#589 (Horizon and RPC fallback), #590 (dead-letter inspection and retry) and #591 (correlation IDs across browser and API calls) are not implemented here.
