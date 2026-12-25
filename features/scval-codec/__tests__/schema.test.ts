import { describe, expect, it } from "vitest";
import { secretSeed, validBase64 } from "@/features/scval-codec/fixtures/scvalCodec.fixture";
import {
  isCodecDirection,
  MAX_INPUT_LENGTH,
  parseScvalCodecInput
} from "@/features/scval-codec/schema";

describe("parseScvalCodecInput", () => {
  it("removes line breaks from wrapped base64", () => {
    const wrapped = ` ${validBase64.slice(0, 4)}\n${validBase64.slice(4)} `;
    expect(parseScvalCodecInput("decode", wrapped)).toEqual({
      ok: true,
      value: { direction: "decode", value: validBase64 }
    });
  });

  it("keeps spaces inside JSON", () => {
    expect(parseScvalCodecInput("encode", ' {"a": "b c"} ')).toMatchObject({
      value: { value: '{"a": "b c"}' }
    });
  });

  it.each([
    ["decode", "   ", "empty_input"],
    ["decode", "a".repeat(MAX_INPUT_LENGTH + 1), "input_too_large"],
    ["decode", '{"type":"void"}', "invalid_base64"],
    ["decode", "AAAAA", "invalid_base64"],
    ["decode", secretSeed, "secret_key_rejected"],
    ["encode", secretSeed, "secret_key_rejected"],
    ["encode", `{"type":"string","value":"${secretSeed}"}`, "secret_key_rejected"]
  ] as const)("%s: %#. gives %3$s", (direction, raw, code) => {
    expect(parseScvalCodecInput(direction, raw)).toEqual({ ok: false, code });
  });

  it("does not mistake base64 with a long run of zero bytes for a secret key", () => {
    const value = `AAAAS${"A".repeat(55)}`;
    expect(parseScvalCodecInput("decode", value)).toMatchObject({ ok: true });
  });

  it("recognises its own directions", () => {
    expect(isCodecDirection("encode")).toBe(true);
    expect(isCodecDirection("sideways")).toBe(false);
  });
});
