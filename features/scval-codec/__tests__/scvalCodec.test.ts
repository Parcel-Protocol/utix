import { describe, expect, it, vi } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import {
  everyKind,
  notAnScVal,
  secretSeed,
  toBase64,
  validBase64
} from "@/features/scval-codec/fixtures/scvalCodec.fixture";
import { ERROR_CATEGORIES, ERROR_CODES } from "@/features/scval-codec/lib/errorNames";
import { exampleBase64, exampleJson } from "@/features/scval-codec/lib/example";
import { runScvalCodec } from "@/features/scval-codec/lib/scvalCodec";

const decode = (value: string) => runScvalCodec({ direction: "decode", value });
const encode = (node: unknown) =>
  runScvalCodec({ direction: "encode", value: typeof node === "string" ? node : JSON.stringify(node) });

describe("every ScVal kind", () => {
  it.each(everyKind)("decodes $name", ({ val, json }) => {
    expect(decode(toBase64(val))).toMatchObject({ ok: true, value: { json } });
  });

  it.each(everyKind)("encodes $name to the SDK's own bytes", ({ val, json }) => {
    expect(encode(json)).toMatchObject({ ok: true, value: { base64: toBase64(val), json } });
  });

  it("covers every kind the SDK knows, so a new one cannot be missed", () => {
    const known = Object.getOwnPropertyNames(xdr.ScValType).filter((name) => /^scv[A-Z]/.test(name));
    const covered = new Set(everyKind.map(({ val }) => val.switch().name));
    expect(known.length).toBeGreaterThan(0);
    expect(known.filter((name) => !covered.has(name as never))).toEqual([]);
  });

  it("round-trips every host error category and code", () => {
    for (const category of Object.keys(ERROR_CATEGORIES)) {
      for (const code of Object.keys(ERROR_CODES)) {
        const json = { type: "error", category, code };
        expect(encode(json)).toMatchObject({ ok: true, value: { json } });
      }
    }
  });
});

describe("in a browser", () => {
  it("gives the SDK text, because the browser Buffer cannot read 64-bit integers", () => {
    const fromXDR = vi.spyOn(xdr.ScVal, "fromXDR");
    try {
      decode(validBase64);
      encode({ type: "u64", value: "1" });
      expect(fromXDR.mock.calls.map(([input]) => typeof input)).toEqual(["string", "string"]);
    } finally {
      fromXDR.mockRestore();
    }
  });
});

describe("decoding failures", () => {
  it.each([
    ["another XDR type", notAnScVal],
    ["a truncated value", toBase64(xdr.ScVal.scvString("hello")).slice(0, 8)],
    ["trailing bytes", Buffer.concat([xdr.ScVal.scvU32(1).toXDR(), Buffer.alloc(4)]).toString("base64")]
  ])("rejects %s", (_, value) => {
    expect(decode(value)).toEqual({ ok: false, code: "invalid_xdr" });
  });

  it("refuses a secret key hidden inside a value", () => {
    const outcome = decode(toBase64(xdr.ScVal.scvString(secretSeed)));
    expect(outcome).toEqual({ ok: false, code: "secret_key_rejected" });
  });

  it.each([201, 15_000])("reports %i levels of nesting instead of crashing", (depth) => {
    const open = Buffer.from("000000100000000100000001", "hex");
    const bytes = Buffer.concat([...Array<Buffer>(depth).fill(open), xdr.ScVal.scvVoid().toXDR()]);
    expect(decode(bytes.toString("base64"))).toEqual({ ok: false, code: "too_deep" });
  });
});

describe("encoding failures", () => {
  it.each([
    ["u32", 4_294_967_296],
    ["u32", -1],
    ["i32", 2_147_483_648],
    ["u64", (1n << 64n).toString()],
    ["i64", (1n << 63n).toString()],
    // The SDK would wrap these two to 0 and to the minimum i128.
    ["u128", (1n << 128n).toString()],
    ["i128", (1n << 127n).toString()],
    ["u256", (1n << 256n).toString()],
    ["i256", (-(1n << 255n) - 1n).toString()],
    ["u256", "9".repeat(5_000)]
  ])("rejects a %s that does not fit", (type, value) => {
    expect(encode({ type, value })).toEqual({
      ok: false,
      code: "integer_out_of_range",
      detail: "$.value"
    });
  });

  it("refuses a bare number JSON has already rounded", () => {
    expect(encode('{"type":"i128","value":9007199254740993}')).toMatchObject({ code: "unsafe_number" });
    expect(encode('{"type":"i128","value":"9007199254740993"}')).toMatchObject({
      ok: true,
      value: { json: { value: "9007199254740993" } }
    });
  });

  it.each([
    ["a fraction", { type: "u32", value: 1.5 }, "$.value"],
    ["an empty integer", { type: "u64", value: "" }, "$.value"],
    ["odd-length hex", { type: "bytes", value: "abc" }, "$.value"],
    ["a symbol with a space", { type: "symbol", value: "a b" }, "$.value"],
    ["a symbol over 32 characters", { type: "symbol", value: "a".repeat(33) }, "$.value"],
    ["an oversized hex symbol", { type: "symbol", hex: "61".repeat(33) }, "$.hex"],
    ["a lone surrogate", '{"type":"string","value":"\\ud800"}', "$.value"],
    ["a bad address", { type: "address", value: "GABC" }, "$.value"],
    ["a bool given as text", { type: "bool", value: "true" }, "$.value"],
    ["a vec that is not a list", { type: "vec", value: {} }, "$.value"],
    ["an unknown error code", { type: "error", category: "auth", code: "nope" }, "$.code"],
    ["an unknown error category", { type: "error", category: "toString", code: "nope" }, "$.category"],
    [
      "a short wasm hash",
      { type: "contractInstance", executable: { type: "wasm", hash: "ab" }, storage: null },
      "$.executable.hash"
    ],
    ["a bare list", [], "$"]
  ])("rejects %s and says where", (_, node, path) => {
    expect(encode(node)).toEqual({ ok: false, code: "invalid_value", detail: path });
  });

  it("points at the exact nested value", () => {
    const node = {
      type: "vec",
      value: [
        { type: "void" },
        { type: "map", value: [{ key: { type: "u32", value: 1 }, val: { type: "u8", value: 1 } }] }
      ]
    };
    expect(encode(node)).toEqual({
      ok: false,
      code: "unknown_type",
      detail: "$.value[1].value[0].val.type"
    });
  });

  it("rejects malformed JSON and nesting past the limit", () => {
    expect(encode("{")).toEqual({ ok: false, code: "invalid_json" });
    const deep = `${'{"type":"vec","value":['.repeat(201)}{"type":"void"}${"]}".repeat(201)}`;
    expect(encode(deep)).toEqual({ ok: false, code: "too_deep" });
  });
});

describe("the built-in example", () => {
  it("is the same value in both forms", () => {
    expect(encode(exampleJson)).toMatchObject({ ok: true, value: { base64: exampleBase64 } });
    expect(decode(exampleBase64)).toMatchObject({ ok: true, value: { json: JSON.parse(exampleJson) } });
  });

  it("reports the encoded size", () => {
    expect(decode(validBase64)).toMatchObject({ value: { byteLength: 8 } });
  });
});
