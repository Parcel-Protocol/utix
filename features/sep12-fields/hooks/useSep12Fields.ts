"use client";

import { useCallback, useRef, useState } from "react";
import { isErr } from "@/core/result/result";
import { shouldRedact, toSep12FieldsErrorCode } from "@/features/sep12-fields/lib/sep12Fields.errors";
import { parseFieldSearch } from "@/features/sep12-fields/schema";
import type {
  FieldSearch,
  FieldSearchResult,
  Sep12FieldsErrorCode
} from "@/features/sep12-fields/types";

export type Sep12FieldsState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; result: FieldSearchResult }
  | { status: "error"; code: Sep12FieldsErrorCode; suggestion?: string };

/**
 * The field table is loaded on the first search, which is what the loading
 * state covers. Searching itself is instant and local.
 */
export function useSep12Fields() {
  const [state, setState] = useState<Sep12FieldsState>({ status: "idle" });
  /** Counts refused secret keys. The panel remounts the form on it. */
  const [redactions, setRedactions] = useState(0);
  const latest = useRef(0);

  const submit = useCallback(async (raw: FieldSearch) => {
    const request = ++latest.current;
    const parsed = parseFieldSearch(raw);
    if (isErr(parsed)) {
      if (shouldRedact(parsed.code)) setRedactions((count) => count + 1);
      setState({ status: "error", code: parsed.code });
      return;
    }

    setState({ status: "loading" });
    try {
      const { searchFields } = await import("@/features/sep12-fields/lib/sep12Fields");
      if (request !== latest.current) return;

      const found = searchFields(parsed.value);
      setState(
        isErr(found)
          ? { status: "error", code: found.code, suggestion: found.detail }
          : { status: "success", result: found.value }
      );
    } catch (error) {
      if (request !== latest.current) return;
      setState({ status: "error", code: toSep12FieldsErrorCode(error) });
    }
  }, []);

  return { state, submit, redactions };
}
