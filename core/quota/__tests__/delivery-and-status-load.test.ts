/**
 * Worst-case load and resource-budget tests (#496) for the delivery dedupe
 * journal, dependency status derivation and replay preflight: bounded memory,
 * bounded work, exactly-once under concurrent bursts, fail-closed saturation.
 */
import { describe, expect, it } from "vitest";
import { createDeliveryClaimStore } from "@/core/notifications/delivery-dedupe";
import { createSafeDelivery } from "@/core/security/safe-delivery";
import { buildDependencyPublicStatus, DEFAULT_CAPABILITY_GRAPH } from "@/core/status/dependency-health";
import { probePublicDependencies } from "@/core/status/dependency-probe";
import { checkProjectionCompatibility, createUpcasterRegistry, type ReplayEvent } from "@/core/replay";

describe("worst-case load: delivery dedupe", () => {
  it("50k-claim burst stays within entry budget and completes in bounded time", () => {
    const store = createDeliveryClaimStore({ maxEntries: 10_000, maxReceipts: 1_000 });
    const started = performance.now();
    let claimed = 0;
    for (let i = 0; i < 50_000; i++) if (store.claim(`k${i}`, 0, 60_000) === "claimed") claimed++;
    expect(claimed).toBe(10_000);
    expect(store.inspect().length).toBeLessThanOrEqual(10_000);
    expect(store.receipts!().length).toBeLessThanOrEqual(1_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("concurrent duplicate fan-out delivers exactly once per recipient/event", async () => {
    let sends = 0;
    const deliver = createSafeDelivery({
      allowlist: { origins: ["https://hooks.example.com"], contentTypes: ["application/json"] },
      send: async () => { sends++; await new Promise((r) => setTimeout(r, 1)); return true; }
    });
    const input = { recipientKey: "r", eventId: "e", destination: "https://hooks.example.com/x", contentType: "application/json", body: "{}" };
    const results = await Promise.all(Array.from({ length: 500 }, () => deliver(input)));
    expect(sends).toBe(1);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("retry storm after failures never exceeds one in-flight send per key", async () => {
    let inFlight = 0;
    let peak = 0;
    let n = 0;
    const deliver = createSafeDelivery({
      allowlist: { origins: ["https://hooks.example.com"], contentTypes: ["application/json"] },
      send: async () => { inFlight++; peak = Math.max(peak, inFlight); await Promise.resolve(); inFlight--; return ++n > 3; }
    });
    const input = { recipientKey: "r", eventId: "e", destination: "https://hooks.example.com/x", contentType: "application/json", body: "{}" };
    for (let round = 0; round < 10; round++) await Promise.all(Array.from({ length: 20 }, () => deliver(input)));
    expect(peak).toBe(1);
    expect(n).toBe(4);
  });
});

describe("worst-case load: status and replay", () => {
  it("probe wall-clock is bounded by timeout x attempts even when upstream hangs", async () => {
    const hang = ((_: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")));
    })) as typeof fetch;
    const started = Date.now();
    const result = await probePublicDependencies({
      horizonUrl: "https://horizon-testnet.stellar.org/", sorobanRpcUrl: "https://soroban-testnet.stellar.org/",
      fetchImpl: hang, timeoutMs: 20, retries: 1
    });
    expect(result).toEqual({ horizon: "down", soroban_rpc: "down" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("status derivation for 1k requests with a full outage stays cheap", () => {
    const started = performance.now();
    for (let i = 0; i < 1_000; i++) buildDependencyPublicStatus({}, i, { horizon: "down", soroban_rpc: "down" }, { capabilities: DEFAULT_CAPABILITY_GRAPH });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("compatibility preflight on a 200k-event log respects the scan budget", async () => {
    let reads = 0;
    const source = {
      read: async (after: number, limit: number): Promise<ReplayEvent[]> => {
        reads++;
        return Array.from({ length: Math.min(limit, 200_000 - after) }, (_, i) =>
          ({ id: `e${after + i + 1}`, sequence: after + i + 1, type: "t", version: 1, payload: {}, occurredAt: "" }));
      }
    };
    const report = await checkProjectionCompatibility({ name: "p", eventVersions: { t: 1 } }, source, createUpcasterRegistry(), { maxEvents: 20_000, batchSize: 1_000 });
    expect(report).toMatchObject({ eventsScanned: 20_000, truncated: true, compatible: true });
    expect(reads).toBe(20);
  });
});
