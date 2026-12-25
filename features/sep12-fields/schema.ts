import { err, ok, type Result } from "@/core/result/result";
import type {
  FieldSearch,
  GroupFilter,
  Sep12FieldsErrorCode
} from "@/features/sep12-fields/types";

export const MAX_QUERY_LENGTH = 100;

const GROUP_FILTERS: readonly GroupFilter[] = [
  "all",
  "person",
  "financial",
  "organization",
  "card"
];

const SECRET_SEED = /(?:^|[^A-Za-z0-9])S[A-Z2-7]{55}(?:$|[^A-Za-z0-9])/;

export function isGroupFilter(value: string): value is GroupFilter {
  return (GROUP_FILTERS as readonly string[]).includes(value);
}

/** An empty query is valid: it lists every field the filters allow. */
export function parseFieldSearch(raw: FieldSearch): Result<FieldSearch, Sep12FieldsErrorCode> {
  if (SECRET_SEED.test(raw.query)) return err("secret_key_rejected");

  // Field names are often copied together with their quotes or backticks.
  const query = raw.query.trim().replace(/^["'`]+|["'`,:]+$/g, "");
  if (query.length > MAX_QUERY_LENGTH) return err("query_too_long");
  return ok({ ...raw, query });
}
