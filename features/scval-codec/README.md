# ScVal Encoder & Decoder

Turns a base64 `ScVal` into readable JSON and back. Both directions run in the
browser and lose nothing: encoding the decoded JSON gives the same bytes.

## The non-obvious decision

**Every value in the JSON names its type.** Plain JSON cannot say whether `5` is
a `u32` or an `i128`, or whether `"abc"` is a string or a symbol, and a contract
rejects the wrong one. So the tool never guesses:

```json
{
  "type": "map",
  "value": [
    {
      "key": { "type": "symbol", "value": "amount" },
      "val": { "type": "i128", "value": "10000000" }
    }
  ]
}
```

## JSON format

| `type` | Other fields |
| --- | --- |
| `void`, `ledgerKeyContractInstance` | none |
| `bool` | `value`: true or false |
| `u32`, `i32` | `value`: number |
| `u64`, `i64`, `timepoint`, `duration`, `u128`, `i128`, `u256`, `i256` | `value`: decimal string |
| `bytes` | `value`: hex |
| `string`, `symbol` | `value`: text, or `hex` when the contents are not valid text |
| `address` | `value`: `G…` or `C…` |
| `vec` | `value`: list of values, or `null` when absent |
| `map` | `value`: list of `{ "key", "val" }`, or `null` when absent |
| `error` | `category` and `code`; the code is a number when the category is `contract` |
| `contractInstance` | `executable` (`wasm` with a `hash`, or `stellarAsset`) and `storage` |
| `ledgerKeyNonce` | `nonce`: decimal string |

## Details worth knowing

- **Integers are range-checked here, not by the SDK.** The SDK's 128-bit encoder
  keeps only the low bits, so 2^128 as a `u128` would silently become 0.
- **Wide integers are strings.** `JSON.parse` rounds anything above 2^53 - 1. A
  bare number past that point is refused, because its digits are already gone.
- **Map order is kept as written.** Contracts only accept maps with unique,
  sorted keys, but re-sorting here would hide what a decoded value really held.
- **Invisible and direction-changing characters are escaped** in the displayed
  JSON, so a string cannot disguise its contents.
- Errors include the path of the value at fault, such as `$.value[1].val`.

## Error codes

| Code | Meaning |
| --- | --- |
| `empty_input` | Nothing was entered |
| `input_too_large` | Over 200,000 characters |
| `secret_key_rejected` | An `S…` secret key was found, directly or inside a value |
| `invalid_base64` | The text is not base64 |
| `invalid_xdr` | The bytes are not exactly one ScVal |
| `invalid_json` | The text does not parse as JSON |
| `unknown_type` | A value has a missing or unrecognised `type` |
| `invalid_value` | A value does not match its type |
| `unsafe_number` | A bare number too large for JSON to hold exactly |
| `integer_out_of_range` | The integer does not fit its type |
| `too_deep` | More than 200 levels of nesting |
| `codec_unavailable` | The converter failed to download |

## Files

| Path | Responsibility |
| --- | --- |
| `schema.ts` | Raw text checks and secret key rejection |
| `lib/scvalCodec.ts` | Entry point; returns a Result |
| `lib/decode.ts`, `lib/encode.ts` | ScVal to JSON and JSON to ScVal |
| `lib/integers.ts` | Integer parsing and range checks |
| `lib/errorNames.ts` | Host error names |
| `hooks/useScvalCodec.ts` | State; loads the codec on first use |
| `fixtures/` | One case for every ScVal kind, built with the SDK |

## Threat boundary

- **Data sources:** The text pasted into the form, and a built-in example.
- **Outbound requests:** None — runs entirely in the browser; pasted values never leave it.
- **Cannot sign or submit:** Any `S…` secret key is refused by `schema.ts`, and again after decoding when one is wrapped inside a value; `__tests__/ScvalCodecPanel.test.tsx` shows it is cleared and never displayed. The slice calls no signing or submission API and builds no transaction.
