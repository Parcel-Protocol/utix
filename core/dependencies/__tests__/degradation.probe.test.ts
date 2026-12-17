import { describe, expect, it } from "vitest";
import { createDegradationTracker } from "../degradation";

const UNAVAILABLE = Object.assign(new Error("upstream"), { status: 503 });
const NOT_FOUND = Object.assign(new Error("missing"), { status: 404 });

function setup() {
  let clock = 1_000_000;
  const tracker = createDegradationTracker({
    failureThreshold: 1,
    recoveryWindowMs: 1_000,
    now: () => clock,
    sleep: async () => {}
  });
  return { tracker, advance: (ms: number) => (clock += ms) };
}

const fail = (error: unknown) => () => {
  throw error;
};

describe("half-open probing and request errors", () => {
  it("sends one probe when calls arrive together", async () => {
    const { tracker, advance } = setup();
    await tracker.callWithFallback("horizon", fail(UNAVAILABLE));
    advance(1_000);

    let release!: (value: string) => void;
    const probe = tracker.callWithFallback("horizon", () => new Promise<string>((resolve) => (release = resolve)));
    let extraCalls = 0;
    const second = await tracker.callWithFallback(
      "horizon",
      () => {
        extraCalls += 1;
        return "primary";
      },
      { fallback: () => "cached" }
    );
    release("live");

    expect(extraCalls).toBe(0);
    expect(second.ok && second.value.source).toBe("fallback");
    expect((await probe).ok).toBe(true);
    expect(tracker.state("horizon").level).toBe("healthy");
  });

  it("probes again after a failed probe and another window", async () => {
    const { tracker, advance } = setup();
    await tracker.callWithFallback("horizon", fail(UNAVAILABLE));
    advance(1_000);
    await tracker.callWithFallback("horizon", fail(UNAVAILABLE));
    advance(1_000);

    const retried = await tracker.callWithFallback("horizon", () => "live");
    expect(retried.ok && retried.value.source).toBe("primary");
  });

  it("does not open the circuit for a missing resource", async () => {
    const { tracker } = setup();
    const result = await tracker.callWithFallback("horizon", fail(NOT_FOUND));

    expect(result.ok).toBe(false);
    expect(tracker.state("horizon")).toMatchObject({ level: "healthy", consecutiveFailures: 0 });
  });

  it("keeps an operator override authoritative over a request error", async () => {
    const { tracker } = setup();
    expect(tracker.override("horizon", "down", { role: "viewer" }).ok).toBe(false);
    tracker.override("horizon", "down", { role: "maintainer" });
    await tracker.callWithFallback("horizon", fail(NOT_FOUND));

    expect(tracker.state("horizon").level).toBe("down");
  });
});
