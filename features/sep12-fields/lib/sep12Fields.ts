import { err, ok, type Result } from "@/core/result/result";
import { judgeName, suggestName, toSnakeCase } from "@/features/sep12-fields/lib/fieldNames";
import { SEP9_FIELDS } from "@/features/sep12-fields/lib/sep9Fields";
import type {
  FieldSearch,
  FieldSearchResult,
  KycField,
  Sep12FieldsErrorCode
} from "@/features/sep12-fields/types";

/** Lower is better; `null` means the field does not match. */
function rank(field: KycField, query: string, meant: string | null): number | null {
  const names = [field.name, field.alias ?? ""].map((name) => name.toLowerCase());
  const wanted = toSnakeCase(query);

  if (names.includes(wanted)) return 0;
  if (meant && (field.name === meant || field.alias === meant)) return 1;
  if (names.some((name) => name.startsWith(wanted))) return 2;
  if (names.some((name) => name.includes(wanted))) return 3;

  const text = [
    ...names,
    field.type,
    field.description,
    field.format ?? "",
    ...(field.synonyms ?? [])
  ]
    .join(" ")
    .toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word)) ? 4 : null;
}

/**
 * Searches the table. When nothing matches, the error detail carries the
 * closest standard name if there is one the filters are hiding.
 */
export function searchFields({
  query,
  group,
  commonOnly
}: FieldSearch): Result<FieldSearchResult, Sep12FieldsErrorCode, string> {
  const allowed = SEP9_FIELDS.filter(
    (field) => (group === "all" || field.group === group) && (!commonOnly || field.common)
  );

  if (!query) {
    return allowed.length
      ? ok({ fields: allowed, verdict: { kind: "search" } })
      : err("no_match");
  }

  const verdict = judgeName(query);
  const meant = verdict.kind === "standard" ? verdict.field : suggestName(query);

  const fields = allowed
    .map((field, index) => ({ field, index, score: rank(field, query, meant) }))
    .filter((entry): entry is typeof entry & { score: number } => entry.score !== null)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(({ field }) => field);

  if (!fields.length) return meant ? err("no_match", meant) : err("no_match");
  return ok({ fields, verdict });
}
