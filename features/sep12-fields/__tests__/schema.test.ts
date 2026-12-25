import { describe, expect, it } from "vitest";
import { search, secretSeed } from "@/features/sep12-fields/fixtures/sep12Fields.fixture";
import { isGroupFilter, MAX_QUERY_LENGTH, parseFieldSearch } from "@/features/sep12-fields/schema";

describe("parseFieldSearch", () => {
  it.each([
    ['  "first_name": ', "first_name"],
    ["`tax_id`", "tax_id"],
    ["", ""]
  ])("reads %j as %j", (raw, query) => {
    expect(parseFieldSearch(search(raw))).toEqual({ ok: true, value: search(query) });
  });

  it("rejects an overlong query", () => {
    expect(parseFieldSearch(search("a".repeat(MAX_QUERY_LENGTH + 1)))).toEqual({
      ok: false,
      code: "query_too_long"
    });
  });

  it("rejects a secret key, quoted or not", () => {
    for (const raw of [secretSeed, `"${secretSeed}"`]) {
      expect(parseFieldSearch(search(raw))).toEqual({ ok: false, code: "secret_key_rejected" });
    }
  });

  it("recognises its own group filters", () => {
    expect(isGroupFilter("card")).toBe(true);
    expect(isGroupFilter("pets")).toBe(false);
  });
});
