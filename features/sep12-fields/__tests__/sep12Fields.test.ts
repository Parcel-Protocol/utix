import { describe, expect, it } from "vitest";
import { search, specificationNames } from "@/features/sep12-fields/fixtures/sep12Fields.fixture";
import { judgeName, suggestName } from "@/features/sep12-fields/lib/fieldNames";
import { SEP9_FIELDS } from "@/features/sep12-fields/lib/sep9Fields";
import { searchFields } from "@/features/sep12-fields/lib/sep12Fields";

const names = (...args: Parameters<typeof search>) => {
  const outcome = searchFields(search(...args));
  return outcome.ok ? outcome.value.fields.map((field) => field.name) : [];
};

describe("the SEP-9 table", () => {
  it.each(["person", "financial", "organization", "card"] as const)(
    "has exactly the %s fields in the specification",
    (group) => {
      expect(names("", { group })).toEqual(specificationNames[group]);
    }
  );

  it("never lists a real field name as someone's wrong name for another field", () => {
    const real = new Set(SEP9_FIELDS.flatMap((field) => [field.name, field.alias]));
    const synonyms = SEP9_FIELDS.flatMap((field) => field.synonyms ?? []);
    expect(synonyms.filter((word) => real.has(word))).toEqual([]);
    expect(new Set(synonyms).size).toBe(synonyms.length);
  });

  it("points a deprecated field at one that exists", () => {
    const deprecated = SEP9_FIELDS.filter((field) => field.replacedBy);
    expect(deprecated.map((field) => field.name)).toEqual(["crypto_memo"]);
    expect(names(deprecated[0].replacedBy ?? "")[0]).toBe("external_transfer_memo");
  });

  it("types files as binary", () => {
    const binary = SEP9_FIELDS.filter((field) => field.type === "binary").map((field) => field.name);
    expect(binary).toEqual([
      "photo_id_front",
      "photo_id_back",
      "notary_approval_of_photo_id",
      "photo_proof_residence",
      "proof_of_income",
      "proof_of_liveness",
      "organization.photo_incorporation_doc",
      "organization.photo_proof_address"
    ]);
  });
});

describe("searchFields", () => {
  it("puts an exact name first, then names that contain it", () => {
    expect(names("address").slice(0, 2)).toEqual(["address", "address_country_code"]);
    expect(names("address")).toContain("employer_address");
  });

  it.each([
    ["last_name", "family_name"],
    ["dob", "birth_date"],
    ["passport", "id_number"],
    ["routing number", "bank_number"],
    ["ISO-08", undefined],
    ["alpha-2", "card.country_code"]
  ])("searching %s leads to %s", (query, expected) => {
    if (expected) expect(names(query)).toContain(expected);
    else expect(names(query)).toEqual([]);
  });

  it("needs every word to match", () => {
    expect(names("bank mexico")).toEqual(["clabe_number"]);
  });

  it("combines the group and commonly requested filters", () => {
    expect(names("", { group: "financial", commonOnly: true })).toEqual([
      "bank_account_number",
      "bank_number"
    ]);
    expect(searchFields(search("", { group: "card", commonOnly: true }))).toEqual({
      ok: false,
      code: "no_match"
    });
  });

  it("names the closest field when the filters hide it", () => {
    expect(searchFields(search("firstName", { group: "card" }))).toEqual({
      ok: false,
      code: "no_match",
      detail: "first_name"
    });
  });

  it("reports nothing found without inventing a suggestion", () => {
    expect(searchFields(search("favourite_colour"))).toEqual({ ok: false, code: "no_match" });
  });
});

describe("judgeName", () => {
  it.each([
    ["first_name", "given_name"],
    ["organization.VAT_number", "organization.VAT_number"],
    ["organization.bank_account_number", "bank_account_number"]
  ])("accepts %s", (name, field) => {
    expect(judgeName(name)).toEqual({ kind: "standard", name, field });
  });

  it("accepts the names SEP-12 builds from a field", () => {
    expect(judgeName("photo_id_front_file_id")).toMatchObject({
      kind: "standard",
      field: "photo_id_front",
      suffix: "_file_id"
    });
    expect(judgeName("mobile_number_verification")).toMatchObject({ suffix: "_verification" });
    // Only a file can have a file ID.
    expect(judgeName("birth_date_file_id")).not.toMatchObject({ kind: "standard" });
  });

  it.each([
    ["firstName", "first_name"],
    ["first-name", "first_name"],
    ["date_of_birth", "birth_date"],
    ["zip_code", "postal_code"],
    ["famly_name", "family_name"],
    ["organization.vat_number", "organization.VAT_number"],
    ["City", "city"]
  ])("flags %s and suggests %s", (name, suggestion) => {
    expect(judgeName(name)).toEqual({ kind: "near_miss", name, suggestion });
  });

  it.each(["phone", "proof of income", "bank"])("treats %s as a search", (query) => {
    expect(judgeName(query)).toEqual({ kind: "search" });
  });

  it("does not stretch a short word into an unrelated name", () => {
    expect(suggestName("cat")).toBeNull();
  });
});
