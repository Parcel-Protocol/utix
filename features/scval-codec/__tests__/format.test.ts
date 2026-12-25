import { describe, expect, it } from "vitest";
import { formatBytes, formatJson } from "@/features/scval-codec/lib/format";

describe("formatJson", () => {
  it("escapes text that would hide or reorder what is on screen", () => {
    const json = { type: "string", value: "a\u202eb\u200bc" } as const;
    const text = formatJson(json);
    expect(text).toContain("a\\u202eb\\u200bc");
    expect(JSON.parse(text)).toEqual(json);
  });

  it("leaves ordinary text readable", () => {
    expect(formatJson({ type: "string", value: "héllo 🦝" })).toContain("héllo 🦝");
  });
});

describe("formatBytes", () => {
  it("handles singular and plural", () => {
    expect(formatBytes(1)).toBe("1 byte");
    expect(formatBytes(8)).toBe("8 bytes");
  });
});
