export type CodecDirection = "decode" | "encode";

export type ScvalCodecErrorCode =
  | "empty_input"
  | "input_too_large"
  | "secret_key_rejected"
  | "invalid_base64"
  | "invalid_xdr"
  | "invalid_json"
  | "unknown_type"
  | "invalid_value"
  | "unsafe_number"
  | "integer_out_of_range"
  | "too_deep"
  | "codec_unavailable";

/** Integers wider than 32 bits. Always decimal strings in the JSON. */
export type WideIntegerType =
  | "u64"
  | "i64"
  | "timepoint"
  | "duration"
  | "u128"
  | "i128"
  | "u256"
  | "i256";

export type IntegerType = "u32" | "i32" | WideIntegerType;

export interface ScMapEntryJson {
  key: ScValJson;
  val: ScValJson;
}

export type ExecutableJson = { type: "wasm"; hash: string } | { type: "stellarAsset" };

/**
 * The readable form of an ScVal.
 *
 * Every node carries its type, because plain JSON cannot say whether `5` is a
 * u32 or an i128, and the contract will reject the wrong one.
 */
export type ScValJson =
  | { type: "void" }
  | { type: "bool"; value: boolean }
  | { type: "u32" | "i32"; value: number }
  | { type: WideIntegerType; value: string }
  /** Hex, two characters per byte. */
  | { type: "bytes"; value: string }
  | { type: "string" | "symbol"; value: string }
  /** Contents that are not text, kept as hex rather than mangled. */
  | { type: "string" | "symbol"; hex: string }
  | { type: "address"; value: string }
  /** `null` is an absent vector, which XDR keeps distinct from an empty one. */
  | { type: "vec"; value: ScValJson[] | null }
  | { type: "map"; value: ScMapEntryJson[] | null }
  | { type: "error"; category: "contract"; code: number }
  | { type: "error"; category: string; code: string }
  | { type: "contractInstance"; executable: ExecutableJson; storage: ScMapEntryJson[] | null }
  | { type: "ledgerKeyContractInstance" }
  | { type: "ledgerKeyNonce"; nonce: string };

export interface ScvalCodecInput {
  direction: CodecDirection;
  value: string;
}

export interface ScvalCodecResult {
  direction: CodecDirection;
  base64: string;
  json: ScValJson;
  byteLength: number;
}

/** Where in the JSON a problem is, for example `$.value[2].key`. */
export type JsonPath = string;
