import { describe, expect, it } from "vitest";
import { createDeliveryClaimStore, readDeliveryReceiptsAuthorized } from "../delivery-dedupe";
import { createSafeDelivery } from "@/core/security/safe-delivery";
import { isOk } from "@/core/result/result";

const TTL = 60_000;

describe("notification delivery dedupe and receipts (#503)", () => {
  it("normal: first claim delivers, replay is suppressed and counted", () => {
    const store = createDeliveryClaimStore();
    expect(store.claim("k", 0, TTL)).toBe("claimed");
    expect(store.commit("k", 10)).toBe(true);
    expect(store.claim("k", 20, TTL)).toBe("duplicate");
    expect(store.receipt!("k")).toMatchObject({ attempts: 1, duplicatesSuppressed: 1, lastOutcome: "delivered", deliveredAt: 10 });
  });

  it("failure then retry: release allows a second attempt and the receipt counts both", () => {
    const store = createDeliveryClaimStore();
    store.claim("k", 0, TTL);
    expect(store.release("k", 5)).toBe(true);
    expect(store.receipt!("k")?.lastOutcome).toBe("failed");
    expect(store.claim("k", 6, TTL)).toBe("claimed");
    store.commit("k", 7);
    expect(store.receipt!("k")).toMatchObject({ attempts: 2, lastOutcome: "delivered" });
  });

  it("unknown outcome keeps the reservation until TTL, then permits retry", () => {
    const store = createDeliveryClaimStore();
    store.claim("k", 0, TTL);
    store.markUnknown!("k", 1);
    expect(store.claim("k", TTL - 1, TTL)).toBe("duplicate");
    expect(store.claim("k", TTL, TTL)).toBe("claimed");
  });

  it("refuses to commit or release an expired reservation", () => {
    const store = createDeliveryClaimStore();
    store.claim("k", 0, TTL);
    expect(store.commit("k", TTL)).toBe(false);
    expect(store.release("k", TTL + 1)).toBe(false);
  });

  it("cannot commit twice or release a delivered claim", () => {
    const store = createDeliveryClaimStore();
    store.claim("k", 0, TTL);
    expect(store.commit("k", 1)).toBe(true);
    expect(store.commit("k", 2)).toBe(false);
    expect(store.release("k", 3)).toBe(false);
  });

  it("rejects malformed keys and TTLs fail-closed", () => {
    const store = createDeliveryClaimStore();
    expect(store.claim("", 0, TTL)).toBe("duplicate");
    expect(store.claim("x".repeat(257), 0, TTL)).toBe("duplicate");
    expect(store.claim("k", Number.NaN, TTL)).toBe("duplicate");
    expect(store.claim("k", 0, 0)).toBe("duplicate");
    expect(store.inspect()).toHaveLength(0);
  });

  it("saturation fails closed and recovers once claims expire", () => {
    const store = createDeliveryClaimStore({ maxEntries: 2 });
    store.claim("a", 0, 10);
    store.claim("b", 0, 10);
    expect(store.claim("c", 5, 10)).toBe("duplicate");
    expect(store.claim("c", 10, 10)).toBe("claimed");
  });

  it("receipt journal is bounded", () => {
    const store = createDeliveryClaimStore({ maxEntries: 100, maxReceipts: 3 });
    for (let i = 0; i < 10; i++) store.claim(`k${i}`, 0, TTL);
    expect(store.receipts!().map((r) => r.key)).toEqual(["k7", "k8", "k9"]);
  });

  it("authorization: viewers cannot read receipts, maintainers and services can", () => {
    const store = createDeliveryClaimStore();
    store.claim("k", 0, TTL);
    expect(readDeliveryReceiptsAuthorized({ role: "viewer" }, store).ok).toBe(false);
    const m = readDeliveryReceiptsAuthorized({ role: "maintainer" }, store, "k");
    expect(isOk(m) && m.value).toHaveLength(1);
    expect(readDeliveryReceiptsAuthorized({ role: "service" }, store).ok).toBe(true);
    expect(readDeliveryReceiptsAuthorized({ role: "nope" as never }, store).ok).toBe(false);
  });

  it("legacy number argument still sets maxEntries", () => {
    const store = createDeliveryClaimStore(1);
    store.claim("a", 0, TTL);
    expect(store.claim("b", 0, TTL)).toBe("duplicate");
  });
});

describe("safe delivery records receipts end-to-end", () => {
  const allowlist = { origins: ["https://hooks.example.com"], contentTypes: ["application/json"] };
  it("records delivered, failed and unknown outcomes", async () => {
    const claims = createDeliveryClaimStore();
    let mode: "ok" | "fail" | "throw" = "fail";
    const deliver = createSafeDelivery({
      allowlist,
      claims,
      now: () => 1,
      send: async () => { if (mode === "throw") throw new Error("socket"); return mode === "ok"; }
    });
    const input = { recipientKey: "r", eventId: "e1", destination: "https://hooks.example.com/utix", contentType: "application/json", body: "{}" };
    const first = await deliver(input);
    expect(first).toEqual({ ok: false, code: "send_failed" });
    mode = "ok";
    expect((await deliver(input)).ok).toBe(true);
    expect((await deliver(input)).ok).toBe(false);
    const [receipt] = claims.receipts!();
    expect(receipt).toMatchObject({ attempts: 2, duplicatesSuppressed: 1, lastOutcome: "delivered" });
    mode = "throw";
    await deliver({ ...input, eventId: "e2" });
    expect(claims.receipts!().find((r) => r.key.includes("e2"))?.lastOutcome).toBe("unknown");
  });
});
