"use client";

import { useCallback, useRef, useState } from "react";
import { isErr } from "@/core/result/result";
import { parseScvalCodecInput } from "@/features/scval-codec/schema";
import type {
  CodecDirection,
  JsonPath,
  ScvalCodecErrorCode,
  ScvalCodecResult
} from "@/features/scval-codec/types";

export type ScvalCodecState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; result: ScvalCodecResult }
  | { status: "error"; code: ScvalCodecErrorCode; path?: JsonPath };

/**
 * The codec pulls in the Stellar SDK, so it is loaded on first use. That
 * download is what the loading state covers; the conversion is instant.
 */
export function useScvalCodec() {
  const [state, setState] = useState<ScvalCodecState>({ status: "idle" });
  /** Counts refused secret keys. The panel remounts the form on it. */
  const [redactions, setRedactions] = useState(0);
  const latest = useRef(0);

  const fail = useCallback((code: ScvalCodecErrorCode, path?: JsonPath) => {
    if (code === "secret_key_rejected") setRedactions((count) => count + 1);
    setState(path ? { status: "error", code, path } : { status: "error", code });
  }, []);

  const submit = useCallback(
    async (direction: CodecDirection, raw: string) => {
      const request = ++latest.current;
      const parsed = parseScvalCodecInput(direction, raw);
      if (isErr(parsed)) return fail(parsed.code);

      setState({ status: "loading" });
      try {
        const { runScvalCodec } = await import("@/features/scval-codec/lib/scvalCodec");
        if (request !== latest.current) return;

        const outcome = runScvalCodec(parsed.value);
        if (isErr(outcome)) fail(outcome.code, outcome.detail);
        else setState({ status: "success", result: outcome.value });
      } catch {
        if (request === latest.current) fail("codec_unavailable");
      }
    },
    [fail]
  );

  const reset = useCallback(() => {
    latest.current += 1;
    setState({ status: "idle" });
  }, []);

  return { state, submit, reset, redactions };
}
