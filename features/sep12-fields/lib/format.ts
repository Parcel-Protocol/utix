import type { FieldType, KycField } from "@/features/sep12-fields/types";

/** The SEP-9 revision the field table was checked against. */
export const SEP9_VERSION = "1.18.0";

export function formatCount(count: number): string {
  return count === 1 ? "1 field" : `${count} fields`;
}

const TYPE_LABELS: Record<FieldType, string> = {
  string: "string",
  number: "number",
  date: "date",
  binary: "binary (file)"
};

export function formatType(field: KycField): string {
  return TYPE_LABELS[field.type];
}
