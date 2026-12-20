import { describe, expect, it } from "vitest";
import { NETWORK_PASSPHRASES } from "@/core/network/config";
import { checkWalletNetwork, identifyWalletNetwork } from "@/core/network/mismatch";
import type { StellarNetwork } from "@/core/network/types";

describe("identifyWalletNetwork", () => {
  it.each([
    [{ network: "TESTNET" }, "testnet"],
    [{ network: "PUBLIC" }, "mainnet"],
    [{ network: " mainnet " }, "mainnet"],
    [{ networkPassphrase: NETWORK_PASSPHRASES.testnet }, "testnet"],
    [{ networkPassphrase: NETWORK_PASSPHRASES.mainnet }, "mainnet"],
    [{ network: "PUBLIC", networkPassphrase: NETWORK_PASSPHRASES.mainnet }, "mainnet"]
  ])("%j → %s", (report, expected) => {
    expect(identifyWalletNetwork(report)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    {},
    { network: "" },
    { network: "FUTURENET" },
    { networkPassphrase: "Test SDF Future Network ; October 2022" },
    // The name and the passphrase disagree: trust neither.
    { network: "TESTNET", networkPassphrase: NETWORK_PASSPHRASES.mainnet }
  ])("cannot identify %j", (report) => {
    expect(identifyWalletNetwork(report)).toBeNull();
  });
});

describe("checkWalletNetwork", () => {
  const onNetwork = (network: StellarNetwork) => ({ networkPassphrase: NETWORK_PASSPHRASES[network] });

  it.each(["read", "sign", "submit"] as const)("matches on %s", (action) => {
    expect(checkWalletNetwork({ selected: "mainnet", wallet: onNetwork("mainnet"), action })).toEqual({
      status: "match",
      network: "mainnet"
    });
  });

  it("blocks signing and submitting on a mismatch, in both directions", () => {
    for (const [selected, other] of [["testnet", "mainnet"], ["mainnet", "testnet"]] as const) {
      for (const action of ["sign", "submit"] as const) {
        const result = checkWalletNetwork({ selected, wallet: onNetwork(other), action });
        expect(result).toMatchObject({ status: "mismatch", blocked: true, code: "network_mismatch", selected, wallet: other });
      }
    }
  });

  it("only warns on a mismatch for read actions", () => {
    const result = checkWalletNetwork({ selected: "testnet", wallet: onNetwork("mainnet"), action: "read" });
    expect(result).toMatchObject({ status: "mismatch", blocked: false });
    expect(result.status === "mismatch" && result.message).toContain("Testnet");
    expect(result.status === "mismatch" && result.message).toContain("Mainnet");
  });

  it("requires a connected wallet to sign, not to read", () => {
    expect(checkWalletNetwork({ selected: "testnet", wallet: null, action: "sign" })).toMatchObject({
      status: "unknown",
      code: "wallet_not_connected",
      blocked: true
    });
    expect(checkWalletNetwork({ selected: "testnet", wallet: undefined, action: "read" })).toMatchObject({
      code: "wallet_not_connected",
      blocked: false
    });
  });

  it("does not guess when the wallet network is unrecognized", () => {
    const wallet = { network: "FUTURENET" };
    expect(checkWalletNetwork({ selected: "testnet", wallet, action: "sign" })).toMatchObject({
      status: "unknown",
      code: "wallet_network_unknown",
      blocked: true
    });
    expect(checkWalletNetwork({ selected: "testnet", wallet, action: "read" })).toMatchObject({ blocked: false });
  });

  it("refuses to act on a selection that is not a known network", () => {
    const result = checkWalletNetwork({ selected: "futurenet" as never, wallet: onNetwork("testnet"), action: "read" });
    expect(result).toMatchObject({ status: "unknown", blocked: true });
  });

  it("recovers once the wallet is switched: the same call is simply made again", () => {
    const selected: StellarNetwork = "mainnet";
    const before = checkWalletNetwork({ selected, wallet: onNetwork("testnet"), action: "sign" });
    const after = checkWalletNetwork({ selected, wallet: onNetwork("mainnet"), action: "sign" });
    expect(before).toMatchObject({ status: "mismatch", blocked: true });
    expect(after).toEqual({ status: "match", network: "mainnet" });
  });
});
