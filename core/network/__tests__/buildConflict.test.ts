import { describe, expect, it, vi } from "vitest";
import { buildForCurrentNetwork, type NetworkBuildSnapshot } from "@/core/network/buildConflict";

const testnet: NetworkBuildSnapshot = { network: "testnet", epoch: 0 };
const mainnet: NetworkBuildSnapshot = { network: "mainnet", epoch: 1 };

describe("buildForCurrentNetwork", () => {
  it("returns a build made for the captured network when it stays current", async () => {
    const build = vi.fn((network) => `xdr:${network}`);
    const result = await buildForCurrentNetwork({ snapshot: testnet, current: () => testnet, authorize: () => true, build });
    expect(result).toEqual({ status: "built", value: "xdr:testnet", snapshot: testnet });
    expect(build).toHaveBeenCalledWith("testnet");
  });

  it("drops output when the network changes during the build", async () => {
    let current = testnet;
    const result = await buildForCurrentNetwork({
      snapshot: testnet, current: () => current, authorize: () => true,
      build: async () => { current = mainnet; return "stale xdr"; }
    });
    expect(result).toEqual({ status: "conflict", startedOn: testnet, current: mainnet });
  });

  it("detects a change before starting and supports an explicit retry on the new snapshot", async () => {
    const build = vi.fn((network) => `xdr:${network}`);
    const conflict = await buildForCurrentNetwork({ snapshot: testnet, current: () => mainnet, authorize: () => true, build });
    expect(conflict.status).toBe("conflict");
    expect(build).not.toHaveBeenCalled();
    const retried = await buildForCurrentNetwork({ snapshot: mainnet, current: () => mainnet, authorize: () => true, build });
    expect(retried).toMatchObject({ status: "built", value: "xdr:mainnet" });
  });

  it("surfaces builder failures without retrying or returning partial output", async () => {
    const error = new Error("source account unavailable");
    const result = await buildForCurrentNetwork({ snapshot: testnet, current: () => testnet, authorize: () => true, build: () => { throw error; } });
    expect(result).toEqual({ status: "failed", error, snapshot: testnet });
  });

  it("does not invoke the builder without authorization", async () => {
    const build = vi.fn();
    const result = await buildForCurrentNetwork({ snapshot: testnet, current: () => testnet, authorize: () => false, build });
    expect(result).toEqual({ status: "unauthorized" });
    expect(build).not.toHaveBeenCalled();
  });
});
