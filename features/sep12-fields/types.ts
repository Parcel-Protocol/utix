export type FieldType = "string" | "number" | "date" | "binary";

export type FieldGroup = "person" | "financial" | "organization" | "card";

/** `all` or one group. */
export type GroupFilter = "all" | FieldGroup;

export interface KycField {
  name: string;
  /** Another standard spelling of the same field. */
  alias?: string;
  type: FieldType;
  group: FieldGroup;
  description: string;
  /** The encoding SEP-9 asks for, when it names one. */
  format?: string;
  /** This reference's guidance, not part of SEP-9. See the README. */
  common?: true;
  /** The field to use instead, when this one is deprecated. */
  replacedBy?: string;
  /** Everyday or non-standard names people look for this field under. */
  synonyms?: readonly string[];
}

export type Sep12FieldsErrorCode =
  | "query_too_long"
  | "secret_key_rejected"
  | "no_match"
  | "reference_unavailable";

export interface FieldSearch {
  query: string;
  group: GroupFilter;
  commonOnly: boolean;
}

/** How SEP-12 extends a SEP-9 name. */
export type NameSuffix = "_file_id" | "_verification";

/**
 * What to say about the query as a field name.
 *
 * - `standard`: exactly a name an anchor will recognise
 * - `near_miss`: written like a field name, but not a standard one
 * - `search`: ordinary search words, nothing to say
 */
export type NameVerdict =
  | { kind: "standard"; name: string; field: string; suffix?: NameSuffix }
  | { kind: "near_miss"; name: string; suggestion: string }
  | { kind: "search" };

export interface FieldSearchResult {
  fields: KycField[];
  verdict: NameVerdict;
}
