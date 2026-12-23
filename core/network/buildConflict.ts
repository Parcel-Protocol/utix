import type { StellarNetwork } from "@/core/network/types";

export interface NetworkBuildSnapshot {
  readonly network: StellarNetwork;
  readonly epoch: number;
}

export type NetworkBuildResult<T> =
  | { readonly status: "built"; readonly value: T; readonly snapshot: NetworkBuildSnapshot }
  | { readonly status: "conflict"; readonly startedOn: NetworkBuildSnapshot; readonly current: NetworkBuildSnapshot }
  | { readonly status: "unauthorized" }
  | { readonly status: "failed"; readonly error: unknown; readonly snapshot: NetworkBuildSnapshot };

/**
 * Build against a captured network identity. Authorization and conflict checks
 * happen before invoking the builder; a network change during async work drops
 * the result so callers cannot sign or submit stale-network output.
 */
export async function buildForCurrentNetwork<T>(input: {
  readonly snapshot: NetworkBuildSnapshot;
  readonly current: () => NetworkBuildSnapshot;
  readonly authorize: () => boolean | Promise<boolean>;
  readonly build: (network: StellarNetwork) => T | Promise<T>;
}): Promise<NetworkBuildResult<T>> {
  if (!(await input.authorize())) return { status: "unauthorized" };

  const before = input.current();
  if (!sameSnapshot(input.snapshot, before)) {
    return { status: "conflict", startedOn: input.snapshot, current: before };
  }

  try {
    const value = await input.build(input.snapshot.network);
    const after = input.current();
    if (!sameSnapshot(input.snapshot, after)) {
      return { status: "conflict", startedOn: input.snapshot, current: after };
    }
    return { status: "built", value, snapshot: input.snapshot };
  } catch (error) {
    return { status: "failed", error, snapshot: input.snapshot };
  }
}

function sameSnapshot(a: NetworkBuildSnapshot, b: NetworkBuildSnapshot): boolean {
  return a.network === b.network && a.epoch === b.epoch;
}
