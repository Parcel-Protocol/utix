import type {
  GroupFilter,
  NameSuffix,
  Sep12FieldsErrorCode
} from "@/features/sep12-fields/types";

export const copy = {
  queryLabel: "Field name or description",
  queryHint: "Try a name from your code, such as firstName, or a word such as passport. Leave empty to list every field.",
  groupLabel: "Group",
  commonLabel: "Commonly requested only",
  submit: "Search fields",

  emptyTitle: "No search yet",
  emptyDescription:
    "Anchors match KYC fields by exact name. Search for a field, or check that a name in your code is a standard one.",

  authorityTitle: "Every anchor decides for itself",
  authorityDescription:
    "SEP-9 makes no field mandatory. “Commonly requested” is guidance only: the anchor's GET /customer response is what lists the fields it needs.",

  standardTitle: (name: string) => `${name} is a standard field name`,
  nearMissTitle: (name: string) => `${name} is not a standard field name`,
  nearMissDescription: (suggestion: string) =>
    `An anchor would not recognise it. The closest standard name is ${suggestion}.`,
  suffixDescription: {
    _file_id: "SEP-12 adds _file_id when a file was uploaded separately and is referred to by its ID.",
    _verification: "SEP-12 adds _verification when sending back a code the anchor gave the customer."
  } satisfies Record<NameSuffix, string>,

  resultTitle: "Fields",
  commonBadge: "Commonly requested",
  deprecatedBadge: "Deprecated",
  labelType: "Type",
  labelGroup: "Group",
  labelFormat: "Format",
  labelAlias: "Also accepted",
  labelReplacedBy: "Use instead",
  suggestion: (name: string) => `The closest standard name is ${name}. Clear the filters to see it.`,
  source: (version: string) => `Checked against SEP-9 version ${version}.`,
  organizationNote:
    "Financial fields also apply to organizations: add the prefix, as in organization.bank_name."
} as const;

export const groupLabels: Record<GroupFilter, string> = {
  all: "All groups",
  person: "Natural person",
  financial: "Financial account",
  organization: "Organization",
  card: "Card"
};

export const errorCopy: Record<Sep12FieldsErrorCode, { title: string; description: string }> = {
  query_too_long: {
    title: "That search is too long",
    description: "Search for one field name or a few words, up to 100 characters."
  },
  secret_key_rejected: {
    title: "That is a secret key",
    description:
      "It was discarded and cleared from the field. No KYC field ever holds a key starting with S; never send one to an anchor."
  },
  no_match: {
    title: "No standard field matches",
    description:
      "Try a different word or clear the filters. If an anchor uses this name, it is the anchor's own field and is described in its GET /customer response."
  },
  reference_unavailable: {
    title: "The field list did not load",
    description: "Part of the page failed to download. Check your connection and try again."
  }
};
