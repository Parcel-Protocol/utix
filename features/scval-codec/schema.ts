import { err, ok, type Result } from "@/core/result/result";
import type { CodecDirection, ScvalCodecErrorCode, ScvalCodecInput } from "@/features/scval-codec/types";

/** Far above any real contract value; stops a pasted file reaching the parser. */
export const MAX_INPUT_LENGTH = 200_000;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** An `S…` secret seed standing alone or quoted inside other text. */
const SECRET_SEED = /(?:^|[^A-Za-z0-9])S[A-Z2-7]{55}(?:$|[^A-Za-z0-9])/;

export function containsSecretSeed(text: string): boolean {
  return SECRET_SEED.test(text);
}

export function isCodecDirection(value: string): value is CodecDirection {
  return value === "decode" || value === "encode";
}

/** Validates the raw text; whether it is a real ScVal is the codec's job. */
export function parseScvalCodecInput(
  direction: CodecDirection,
  raw: string
): Result<ScvalCodecInput, ScvalCodecErrorCode> {
  if (raw.length > MAX_INPUT_LENGTH) return err("input_too_large");

  const trimmed = raw.trim();
  if (!trimmed) return err("empty_input");
  if (containsSecretSeed(trimmed)) return err("secret_key_rejected");
  if (direction === "encode") return ok({ direction, value: trimmed });

  // Base64 is often pasted out of wrapped terminal output.
  const value = trimmed.replace(/\s+/g, "");
  if (!BASE64.test(value) || value.length % 4 !== 0) return err("invalid_base64");
  return ok({ direction, value });
}
