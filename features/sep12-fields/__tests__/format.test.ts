import { describe, expect, it } from "vitest";
import { formatCount, formatType } from "@/features/sep12-fields/lib/format";
import { SEP9_FIELDS } from "@/features/sep12-fields/lib/sep9Fields";

describe("formatCount", () => {
  it("handles singular and plural", () => {
    expect(formatCount(1)).toBe("1 field");
    expect(formatCount(76)).toBe("76 fields");
  });
});

describe("formatType", () => {
  it("says that binary fields are files", () => {
    const photo = SEP9_FIELDS.find((field) => field.name === "photo_id_front");
    expect(photo && formatType(photo)).toBe("binary (file)");
  });
});
