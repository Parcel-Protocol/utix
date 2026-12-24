// Worst-case load and resource-budget tests (#547)
// Covers idempotency, retry budgets, and resource exhaustion paths.

import { describe, it, expect, vi } from "vitest";
import { sessionManager } from "@/core/sessions";
import { createDeliveryClaimStore, type DeliveryClaimStore } from "@/core/notifications/delivery-dedupe";
import { PolicySimulator } from "@/core/policy/simulation";
import { PolicyDefinition, type SimulationTargetRecord } from "@/core/policy/types";

describe("worst-case load and resource budget", () => {
  // Session revocation retry budget
  const MAX_REVOCATION_RETRIES = 3;

  it("should not exceed max revocation retries", () => {
    let attempts = 0;
    const fn = () => {
      attempts += 1;
      if (attempts <= MAX_REVOCATION_RETRIES) return { ok: false };
      return { ok: true };
    };
    const result = sessionManager.retryRevocation(fn, MAX_REVOCATION_RETRIES);
    expect(result.ok).toBe(true);
    expect(attempts).toBeLessThanOrEqual(MAX_REVOCATION_RETRIES);
  });

  it("should exhaust retry budget and return error", () => {
    let attempts = 0;
    const fn = () => {
      attempts += 1;
      return { ok: false };
    };
    const result = sessionManager.retryRevocation(fn, 2);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("revocation_retries_exhausted");
    expect(attempts).toBe(3); // initial + 2 retries
  });

  // Delivery claim store saturation
  it("should fail gracefully when delivery claim store is saturated", () => {
    const store: DeliveryClaimStore = createDeliveryClaimStore(2); // max 2 entries
    // Claim 2 entries
    const r1 = store.claim("key1", Date.now(), 60_000);
    const r2 = store.claim("key2", Date.now(), 60_000);
    expect(r1).toBe("claimed");
    expect(r2).toBe("claimed");
    // Third claim should fail due to saturation
    const r3 = store.claim("key3", Date.now(), 60_000);
    expect(r3).toBe("duplicate");
  });

  // Policy simulation should be read-only
  it("policy simulation should not mutate target records", () => {
    const policy: PolicyDefinition = {
      id: "test-policy",
      name: "Test Policy",
      description: "Test",
      scope: "accounts",
      version: 1,
      rules: [],
      parameters: {
        maxBaseFeeStroops: 1000,
      },
    };

    const targetRecords: SimulationTargetRecord[] = [
      {
        id: "acc-1",
        type: "account" as const,
        attributes: { masterWeight: 5, subentryCount: 2 },
      },
    ];

    const beforeIds = new Set(targetRecords.map((r) => r.id));
    PolicySimulator.simulate(policy, targetRecords);
    const afterIds = new Set(targetRecords.map((r) => r.id));
    expect(afterIds).toEqual(beforeIds);
  });
});
