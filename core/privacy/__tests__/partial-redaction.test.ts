import { describe, expect, it } from "vitest";
import { scanForSensitiveLeaks, verifyPrivacyCompliance } from "@/core/privacy";

const SEED = `S${"A".repeat(55)}`;

describe("partially redacted strings (#388)", () => {
  it.each([
    ["a Stellar seed", `retry with ${SEED}; earlier key [REDACTED]`],
    ["a bearer token", "Authorization: Bearer abc.def-ghi (cookie [REDACTED])"]
  ])("still reports %s next to a [REDACTED] marker", (_name, message) => {
    expect(scanForSensitiveLeaks({ message })).toHaveLength(1);
    expect(verifyPrivacyCompliance({ message }).ok).toBe(false);
  });

  it("accepts fully redacted strings", () => {
    expect(scanForSensitiveLeaks({ message: "Bearer [REDACTED], seed [REDACTED]" })).toEqual([]);
  });
});
