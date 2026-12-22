import type { JsonPath, ScvalCodecErrorCode } from "@/features/scval-codec/types";

/**
 * Carries a code and location out of the recursive walk. It never leaves the
 * codec: `runScvalCodec` turns it into a Result.
 */
export class CodecFailure extends Error {
  constructor(
    readonly code: ScvalCodecErrorCode,
    readonly path?: JsonPath
  ) {
    super(code);
    this.name = "CodecFailure";
  }
}

/** Maps anything thrown while converting to this tool's codes. */
export function toCodecFailure(error: unknown, fallback: ScvalCodecErrorCode): CodecFailure {
  if (error instanceof CodecFailure) return error;
  // The SDK reads XDR recursively, so extreme nesting exhausts the stack.
  if (error instanceof RangeError) return new CodecFailure("too_deep");
  return new CodecFailure(fallback);
}
