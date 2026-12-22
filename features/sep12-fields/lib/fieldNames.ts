import { SEP9_FIELDS } from "@/features/sep12-fields/lib/sep9Fields";
import type { KycField, NameSuffix, NameVerdict } from "@/features/sep12-fields/types";

const ORGANIZATION = "organization.";
const SUFFIXES: readonly NameSuffix[] = ["_file_id", "_verification"];

/** One typo in a short name, two in a longer one. */
const maxTypos = (name: string) => (name.length <= 5 ? 1 : 2);

/** Every spelling SEP-9 accepts, including financial fields of an organization. */
const STANDARD_NAMES: ReadonlyMap<string, KycField> = new Map(
  SEP9_FIELDS.flatMap((field) => {
    const names = [field.name, ...(field.alias ? [field.alias] : [])];
    if (field.group === "financial") names.push(ORGANIZATION + field.name);
    return names.map((name) => [name, field] as const);
  })
);

const SYNONYMS: ReadonlyMap<string, string> = new Map(
  SEP9_FIELDS.flatMap((field) => (field.synonyms ?? []).map((word) => [word, field.name] as const))
);

/** `firstName`, `First Name` and `first-name` all become `first_name`. */
export function toSnakeCase(text: string): string {
  return text
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

const CANONICAL: ReadonlyMap<string, string> = new Map(
  [...STANDARD_NAMES.keys()].map((name) => [toSnakeCase(name), name])
);

function findStandard(name: string): Extract<NameVerdict, { kind: "standard" }> | null {
  const direct = STANDARD_NAMES.get(name);
  if (direct) return { kind: "standard", name, field: direct.name };

  for (const suffix of SUFFIXES) {
    const field = name.endsWith(suffix) ? STANDARD_NAMES.get(name.slice(0, -suffix.length)) : undefined;
    // Only files are uploaded separately and referred to by ID.
    if (field && (suffix !== "_file_id" || field.type === "binary")) {
      return { kind: "standard", name, field: field.name, suffix };
    }
  }
  return null;
}

/** Edits needed to turn one name into the other. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const swap = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(previous[j] + 1, current[j - 1] + 1, swap));
    }
    previous = current;
  }
  return previous[b.length];
}

/** The standard name someone most likely meant, or `null`. */
export function suggestName(query: string): string | null {
  const wanted = toSnakeCase(query);
  const known = CANONICAL.get(wanted) ?? SYNONYMS.get(wanted);
  if (known) return known;

  let best: { name: string; edits: number } | null = null;
  for (const [candidate, name] of CANONICAL) {
    const edits = distance(wanted, candidate);
    if (edits <= maxTypos(candidate) && (!best || edits < best.edits)) best = { name, edits };
  }
  return best?.name ?? null;
}

/** True for text written the way code writes a name, rather than search words. */
function looksLikeName(query: string): boolean {
  return /^[A-Za-z][\w.-]*$/.test(query) && (/[_.-]/.test(query) || /[a-z][A-Z]/.test(query));
}

export function judgeName(query: string): NameVerdict {
  const standard = findStandard(query);
  if (standard) return standard;

  const suggestion = suggestName(query);
  // A single everyday word such as "phone" is a search until it is clearly a
  // wrong name; "City" differs from a standard name only by its capital.
  const isName = looksLikeName(query) || CANONICAL.has(query.toLowerCase());
  return suggestion && isName ? { kind: "near_miss", name: query, suggestion } : { kind: "search" };
}
