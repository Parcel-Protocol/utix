import type { CodecDirection, ScvalCodecErrorCode } from "@/features/scval-codec/types";

export const copy = {
  directionLabel: "Convert",
  decodeOption: "Base64 ScVal to JSON",
  encodeOption: "JSON to base64 ScVal",

  base64Label: "Base64 ScVal",
  base64Hint: "The XDR of one ScVal, as returned by an RPC, an explorer or a contract event.",
  jsonLabel: "Tagged JSON",
  jsonHint:
    "Every value names its type. Write integers of 64 bits or more as strings, bytes as hex, and maps as a list of key and val pairs.",
  submit: "Convert",
  reset: "Reset",
  example: "Use an example",

  emptyTitle: "Nothing converted yet",
  emptyDescription: "Paste an ScVal, or load the example to see how nested values are written.",

  resultJson: "Readable JSON",
  resultBase64: "Base64 ScVal",
  labelType: "Type",
  labelSize: "Encoded size",
  copyJson: "JSON",
  copyBase64: "base64 ScVal",
  mapOrderNote:
    "Map entries keep the order you wrote them in. Contracts only accept maps whose keys are unique and sorted.",
  locationPrefix: "Found at"
} as const;

export const directionLabels: Record<CodecDirection, string> = {
  decode: copy.decodeOption,
  encode: copy.encodeOption
};

export const errorCopy: Record<ScvalCodecErrorCode, { title: string; description: string }> = {
  empty_input: {
    title: "Nothing to convert",
    description: "Paste a value first, or load the example."
  },
  input_too_large: {
    title: "That input is too long",
    description: "The limit is 200,000 characters. Convert one ScVal at a time, not a whole response."
  },
  secret_key_rejected: {
    title: "That contains a secret key",
    description:
      "It was discarded and cleared from the field. Never paste a key starting with S here or put one in contract data, which anyone can read."
  },
  invalid_base64: {
    title: "That is not base64",
    description:
      "Base64 uses A-Z, a-z, 0-9, + and /, and its length is a multiple of four. Check that nothing was cut off, or switch direction if this is JSON."
  },
  invalid_xdr: {
    title: "That base64 is not an ScVal",
    description:
      "The bytes do not decode to exactly one ScVal. A transaction envelope, a ledger entry or a contract event is a different XDR type: copy the value from inside it."
  },
  invalid_json: {
    title: "That is not valid JSON",
    description: "Check for a missing quote or bracket, or a trailing comma."
  },
  unknown_type: {
    title: "A value has no recognised type",
    description:
      'Each value needs a "type": void, bool, u32, i32, u64, i64, timepoint, duration, u128, i128, u256, i256, bytes, string, symbol, address, vec, map, error, contractInstance, ledgerKeyContractInstance or ledgerKeyNonce.'
  },
  invalid_value: {
    title: "A value does not match its type",
    description:
      "Bytes must be hex with two characters per byte, symbols up to 32 letters, digits or underscores, and addresses a valid G… or C… address."
  },
  unsafe_number: {
    title: "That number has already lost digits",
    description:
      'JSON rounds integers above 9007199254740991. Write it as a string instead, for example "9007199254740993".'
  },
  integer_out_of_range: {
    title: "That integer does not fit its type",
    description: "Use a wider type, or a signed one (i…) if the number is negative."
  },
  too_deep: {
    title: "That value is nested too deeply",
    description: "The limit is 200 levels, which is more than a contract will accept."
  },
  codec_unavailable: {
    title: "The converter did not load",
    description: "Part of the page failed to download. Check your connection and try again."
  }
};
