import { xdr } from "@stellar/stellar-sdk";
import { err, ok, type Result } from "@/core/result/result";
import { toJson } from "@/features/scval-codec/lib/decode";
import { toScVal } from "@/features/scval-codec/lib/encode";
import { toCodecFailure } from "@/features/scval-codec/lib/scvalCodec.errors";
import { containsSecretSeed } from "@/features/scval-codec/schema";
import type {
  JsonPath,
  ScvalCodecErrorCode,
  ScvalCodecInput,
  ScvalCodecResult
} from "@/features/scval-codec/types";

type CodecOutcome = Result<ScvalCodecResult, ScvalCodecErrorCode, JsonPath>;

/** Reads the value back out of its own bytes, so the JSON shows what they say. */
function describe(direction: ScvalCodecInput["direction"], base64: string): CodecOutcome {
  // Pass the text, not a Buffer: the Buffer that Next.js provides in browsers
  // has no BigInt readers, so the SDK would fail on every 64-bit integer.
  const json = toJson(xdr.ScVal.fromXDR(base64, "base64"));
  const bytes = Buffer.from(base64, "base64");

  // A seed can be wrapped in an ScVal string, where the raw base64 hides it.
  if (containsSecretSeed(JSON.stringify(json))) return err("secret_key_rejected");
  return ok({ direction, base64: bytes.toString("base64"), json, byteLength: bytes.length });
}

function encode(text: string): CodecOutcome {
  let node: unknown;
  try {
    node = JSON.parse(text);
  } catch {
    return err("invalid_json");
  }
  return describe("encode", toScVal(node).toXDR("base64"));
}

/** Converts in either direction. Expected failures come back as a Result. */
export function runScvalCodec({ direction, value }: ScvalCodecInput): CodecOutcome {
  try {
    return direction === "decode" ? describe(direction, value) : encode(value);
  } catch (error) {
    const failure = toCodecFailure(error, direction === "decode" ? "invalid_xdr" : "invalid_value");
    return err(failure.code, failure.path);
  }
}
