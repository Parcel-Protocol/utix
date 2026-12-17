import { describe, expect, it } from "vitest";
import {
  buildDependencyPublicStatus,
  DEFAULT_CAPABILITY_GRAPH,
  deriveCapabilityStatus,
  validateCapabilityGraph
} from "../dependency-health";
import { probePublicDependencies } from "../dependency-probe";

const NOW = Date.UTC(2026, 11, 1);
const feedOf = (r: ReturnType<typeof buildDependencyPublicStatus>) => {
  if (!("feed" in r.body)) throw Error("missing feed");
  return r.body.feed;
};

describe("dependency-aware capability status (#502)", () => {
  it("normal: all healthy publishes every capability operational", () => {
    const feed = feedOf(buildDependencyPublicStatus({}, NOW, { horizon: "healthy", soroban_rpc: "healthy" }, { capabilities: DEFAULT_CAPABILITY_GRAPH }));
    expect(feed.status).toBe("operational");
    expect(feed.components.map((c) => c.id).sort()).toEqual(["account_tools", "contract_tools", "fee_insights", "horizon", "soroban_rpc"]);
  });

  it("failure: required dependency outage takes dependents down, optional only degrades", () => {
    const feed = feedOf(buildDependencyPublicStatus({}, NOW, { horizon: "healthy", soroban_rpc: "down" }, { capabilities: DEFAULT_CAPABILITY_GRAPH }));
    const byId = Object.fromEntries(feed.components.map((c) => [c.id, c.status]));
    expect(byId).toMatchObject({ account_tools: "operational", contract_tools: "major_outage", fee_insights: "degraded" });
  });

  it("unprobed dependencies never count as healthy", () => {
    expect(deriveCapabilityStatus({ id: "x", name: "X", requires: ["horizon"] }, {})).toBe("degraded");
  });

  it("legacy call without a graph keeps the original two-component payload", () => {
    const feed = feedOf(buildDependencyPublicStatus({}, NOW, { horizon: "healthy", soroban_rpc: "healthy" }));
    expect(feed.components).toHaveLength(2);
  });

  it("invalid graphs are rejected and fall back to raw dependencies", () => {
    const bad = [{ id: "horizon", name: "dup", requires: ["nope" as never] }];
    expect(validateCapabilityGraph(bad).length).toBeGreaterThan(0);
    expect(validateCapabilityGraph(DEFAULT_CAPABILITY_GRAPH)).toEqual([]);
    const feed = feedOf(buildDependencyPublicStatus({}, NOW, { horizon: "healthy", soroban_rpc: "healthy" }, { capabilities: bad }));
    expect(feed.components).toHaveLength(2);
  });

  it("does not publish diagnostics in capability components", () => {
    const body = JSON.stringify(buildDependencyPublicStatus({}, NOW, { horizon: "down" }, { capabilities: DEFAULT_CAPABILITY_GRAPH }).body);
    expect(body).not.toMatch(/https?:\/\//);
  });
});

describe("dependency probe retry", () => {
  const urls = { horizonUrl: "https://horizon-testnet.stellar.org/", sorobanRpcUrl: "https://soroban-testnet.stellar.org/" };
  it("retries a transient network error once, then reports healthy", async () => {
    let calls = 0;
    const result = await probePublicDependencies({
      ...urls,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        calls++;
        if (calls <= 2) throw new TypeError("network");
        return init?.method === "POST" ? Response.json({ result: { status: "healthy" } }) : new Response(null, { status: 200 });
      }) as typeof fetch
    });
    expect(result).toEqual({ horizon: "healthy", soroban_rpc: "healthy" });
    expect(calls).toBe(4);
  });

  it("gives up after the bounded retry budget and reports down", async () => {
    let calls = 0;
    const result = await probePublicDependencies({ ...urls, retries: 5, fetchImpl: (async () => { calls++; throw new TypeError("x"); }) as typeof fetch });
    expect(result).toEqual({ horizon: "down", soroban_rpc: "down" });
    expect(calls).toBe(6); // clamped to 2 retries per dependency
  });

  it("never retries an HTTP answer", async () => {
    let calls = 0;
    await probePublicDependencies({ ...urls, fetchImpl: (async () => { calls++; return new Response(null, { status: 503 }); }) as typeof fetch });
    expect(calls).toBe(2);
  });
});
