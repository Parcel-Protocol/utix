/**
 * Bounded, authorized pagination over the operation history.
 *
 * The operator tools used to read `storage.list()` and render all of it. With a
 * long history that is an unbounded read on every refresh. This returns one
 * page at a time, newest first, with a hard cap on the page size.
 *
 * Paging is cursor based (`core/pagination/cursor`), so a record that is
 * added, finished or removed between two requests never repeats or skips a
 * neighbour: the next page resumes after the last row the caller saw.
 *
 * Expected failures are returned, not thrown. A storage failure is reported as
 * `storage_unavailable` and changes nothing, so the caller retries the same
 * request, with the same cursor, until it succeeds.
 */

import type { Role } from "@/core/auth/types";
import { hasPermission } from "@/core/auth/types";
import { decodeCursor, paginateByCursor } from "@/core/pagination/cursor";
import { err, ok, type Result } from "@/core/result/result";
import { summarizeOperation, type OperationSummary } from "@/core/operations/diagnostics";
import type { OperationRecord, OperationState, OperationStorage } from "@/core/operations/types";

export const DEFAULT_HISTORY_PAGE_SIZE = 25;
export const MAX_HISTORY_PAGE_SIZE = 100;

export type HistoryErrorCode =
  | "permission_denied"
  | "invalid_page_size"
  | "invalid_cursor"
  | "storage_unavailable";

export interface OperationHistoryQuery {
  /** Role of the caller; reading the history needs `admin:recovery`. */
  readonly role: Role;
  /** Rows per page, 1 to `MAX_HISTORY_PAGE_SIZE`. Larger values are capped. */
  readonly pageSize?: number;
  /** `nextCursor` from the previous page. */
  readonly cursor?: string;
  /** Only operations in one of these states. */
  readonly states?: readonly OperationState[];
  /** Only operations of this kind. */
  readonly kind?: string;
}

export interface OperationHistoryItem {
  readonly id: string;
  readonly kind: string;
  readonly state: OperationState;
  readonly updatedAt: string;
  readonly summary: OperationSummary;
}

export interface OperationHistoryPage {
  readonly items: readonly OperationHistoryItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  /** Page size actually used, after capping. */
  readonly pageSize: number;
}

const SEPARATOR = "|";

/** Sort key: newest update first, ties broken by id so the order is total. */
function keyOf(record: OperationRecord): string {
  return `${record.updatedAt}${SEPARATOR}${record.id}`;
}

function compareKeys(left: string, right: string): number {
  const [leftTime, ...leftId] = left.split(SEPARATOR);
  const [rightTime, ...rightId] = right.split(SEPARATOR);
  if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
  const leftRest = leftId.join(SEPARATOR);
  const rightRest = rightId.join(SEPARATOR);
  if (leftRest === rightRest) return 0;
  return leftRest < rightRest ? -1 : 1;
}

export function listOperationHistory(
  storage: OperationStorage,
  query: OperationHistoryQuery
): Result<OperationHistoryPage, HistoryErrorCode> {
  if (!hasPermission(query.role, "admin:recovery")) return err("permission_denied");

  let pageSize = DEFAULT_HISTORY_PAGE_SIZE;
  if (query.pageSize !== undefined) {
    if (!Number.isFinite(query.pageSize) || query.pageSize < 1) return err("invalid_page_size");
    pageSize = Math.min(Math.floor(query.pageSize), MAX_HISTORY_PAGE_SIZE);
  }

  if (query.cursor !== undefined && decodeCursor(query.cursor) === null) return err("invalid_cursor");

  let records: readonly OperationRecord[];
  try {
    records = storage.list();
  } catch {
    return err("storage_unavailable");
  }

  const states = query.states ? new Set<OperationState>(query.states) : null;
  const ordered = records
    .filter((record) => (states ? states.has(record.state) : true))
    .filter((record) => (query.kind === undefined ? true : record.kind === query.kind))
    .sort((left, right) => compareKeys(keyOf(left), keyOf(right)));

  const page = paginateByCursor(ordered, {
    pageSize,
    getKey: keyOf,
    compareKeys,
    cursor: query.cursor
  });

  return ok({
    items: page.items.map((record) => ({
      id: record.id,
      kind: record.kind,
      state: record.state,
      updatedAt: record.updatedAt,
      summary: summarizeOperation(record)
    })),
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    pageSize
  });
}
