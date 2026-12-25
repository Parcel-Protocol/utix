import type { Sep12FieldsErrorCode } from "@/features/sep12-fields/types";

/** Codes after which the typed text must be cleared, not just refused. */
export function shouldRedact(code: Sep12FieldsErrorCode): boolean {
  return code === "secret_key_rejected";
}

/** The only thing that can throw is downloading the field table itself. */
export function toSep12FieldsErrorCode(error: unknown): Sep12FieldsErrorCode {
  void error;
  return "reference_unavailable";
}
