/**
 * Network mismatch detection for wallet-connected actions.
 *
 * Utix lets the user pick testnet or mainnet, while a wallet such as Freighter
 * keeps its own selection. Signing a transaction built for one network in a
 * wallet set to the other either fails late or, worse, signs something the
 * user did not mean to. `checkWalletNetwork` compares the two before an action
 * and says what to do.
 *
 * It is pure: nothing is stored, so after the user switches the wallet (or the
 * app) the caller simply runs the check again. Actions that only read are
 * never blocked; they are told about the mismatch. Actions that sign or submit
 * are blocked on a mismatch and also when the wallet's network cannot be
 * identified, because guessing could sign for the wrong chain.
 */

import { NETWORK_LABELS, NETWORK_PASSPHRASES } from "@/core/network/config";
import { isStellarNetwork, STELLAR_NETWORKS, type StellarNetwork } from "@/core/network/types";

export type WalletActionKind = "read" | "sign" | "submit";

export interface WalletNetworkReport {
  /** Network name as a wallet reports it, e.g. `TESTNET`, `PUBLIC`, `mainnet`. */
  readonly network?: string | null;
  /** Network passphrase as a wallet reports it. Wins over `network` when both are set. */
  readonly networkPassphrase?: string | null;
}

export type NetworkCheckCode =
  | "wallet_not_connected"
  | "wallet_network_unknown"
  | "network_mismatch";

export type NetworkCheck =
  | { readonly status: "match"; readonly network: StellarNetwork }
  | {
      readonly status: "mismatch";
      readonly selected: StellarNetwork;
      readonly wallet: StellarNetwork;
      readonly blocked: boolean;
      readonly code: "network_mismatch";
      readonly message: string;
    }
  | {
      readonly status: "unknown";
      readonly selected: StellarNetwork;
      readonly blocked: boolean;
      readonly code: Exclude<NetworkCheckCode, "network_mismatch">;
      readonly message: string;
    };

const NAME_ALIASES: Readonly<Record<string, StellarNetwork>> = {
  testnet: "testnet",
  test: "testnet",
  mainnet: "mainnet",
  public: "mainnet",
  pubnet: "mainnet"
};

/**
 * Network a wallet report points at, or `null` when it is missing, unknown
 * (futurenet, standalone) or contradicts itself (name says one network and the
 * passphrase another).
 */
export function identifyWalletNetwork(report: WalletNetworkReport | null | undefined): StellarNetwork | null {
  if (!report) return null;

  const fromPassphrase = report.networkPassphrase
    ? (STELLAR_NETWORKS.find((network) => NETWORK_PASSPHRASES[network] === report.networkPassphrase) ?? null)
    : null;
  if (report.networkPassphrase && !fromPassphrase) return null;

  const name = typeof report.network === "string" ? report.network.trim().toLowerCase() : "";
  const fromName = name ? (NAME_ALIASES[name] ?? null) : null;
  if (name && !fromName) return null;

  if (fromPassphrase && fromName && fromPassphrase !== fromName) return null;
  return fromPassphrase ?? fromName;
}

function blocksAction(action: WalletActionKind): boolean {
  return action === "sign" || action === "submit";
}

export function checkWalletNetwork(input: {
  readonly selected: StellarNetwork;
  /** `null` or `undefined` when no wallet is connected. */
  readonly wallet: WalletNetworkReport | null | undefined;
  readonly action: WalletActionKind;
}): NetworkCheck {
  const { selected, action } = input;
  // A selection that is not a known network is a caller bug; refuse to act on it.
  if (!isStellarNetwork(selected)) {
    return {
      status: "unknown",
      selected: "testnet",
      blocked: true,
      code: "wallet_network_unknown",
      message: "The selected network is not recognized, so nothing was signed."
    };
  }

  if (!input.wallet) {
    return {
      status: "unknown",
      selected,
      blocked: blocksAction(action),
      code: "wallet_not_connected",
      message: "Connect a wallet to continue."
    };
  }

  const wallet = identifyWalletNetwork(input.wallet);
  if (!wallet) {
    return {
      status: "unknown",
      selected,
      blocked: blocksAction(action),
      code: "wallet_network_unknown",
      message: `Utix could not tell which network the wallet is on. Set it to ${NETWORK_LABELS[selected]} and try again.`
    };
  }

  if (wallet === selected) return { status: "match", network: selected };

  return {
    status: "mismatch",
    selected,
    wallet,
    blocked: blocksAction(action),
    code: "network_mismatch",
    message: `Utix is on ${NETWORK_LABELS[selected]} but the wallet is on ${NETWORK_LABELS[wallet]}. Switch one of them so they match.`
  };
}
