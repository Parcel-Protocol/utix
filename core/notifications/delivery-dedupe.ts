/**
 * Small bounded dedupe journal shared by notification and outbound webhook
 * delivery orchestrators (#503). Keep one journal per durable delivery
 * namespace; counters and receipts are for observability, never payloads or
 * private addresses.
 *
 * Lifecycle of a key:
 *   claim -> reserved --commit--> delivered   (duplicates rejected until TTL)
 *                     --release-> (gone)      (definite failure, retry allowed)
 *                     --TTL-----> (gone)      (unknown outcome, retry after TTL)
 *
 * Receipts are a separate bounded journal so an operator can answer "was this
 * delivered, how many attempts, what was the last outcome" after the claim
 * itself has expired.
 */
import type { AuthContext } from "@/core/auth/middleware";
import { hasPermission } from "@/core/auth/types";
import { err, ok, type Result } from "@/core/result/result";

export interface DeliveryClaim {
  readonly key: string;
  readonly expiresAt: number;
  readonly status: "reserved" | "delivered";
}

export type DeliveryOutcome = "delivered" | "failed" | "unknown" | "duplicate_suppressed";

export interface DeliveryReceipt {
  readonly key: string;
  readonly attempts: number;
  readonly duplicatesSuppressed: number;
  readonly lastOutcome: DeliveryOutcome;
  readonly firstAttemptAt: number;
  readonly lastAttemptAt: number;
  readonly deliveredAt?: number;
}

export interface DeliveryClaimStore {
  claim(key: string, now: number, ttlMs: number): "claimed" | "duplicate";
  /** Marks a live reservation delivered. False when missing, expired or already delivered. */
  commit(key: string, now?: number): boolean;
  /** Drops a live reservation after a definite failure so a retry may claim it. */
  release(key: string, now?: number): boolean;
  /** Records an attempt whose outcome is unknown; the reservation is kept until TTL. */
  markUnknown?(key: string, now?: number): void;
  receipt?(key: string): DeliveryReceipt | undefined;
  receipts?(): readonly DeliveryReceipt[];
  inspect(): readonly DeliveryClaim[];
}

export interface DeliveryClaimStoreOptions {
  readonly maxEntries?: number;
  readonly maxReceipts?: number;
}

const MAX_KEY_LENGTH = 256;

export function createDeliveryClaimStore(
  limits: number | DeliveryClaimStoreOptions = 10_000
): DeliveryClaimStore {
  const options = typeof limits === "number" ? { maxEntries: limits } : limits;
  const maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  const maxReceipts = Math.max(1, options.maxReceipts ?? maxEntries);
  const claims = new Map<string, DeliveryClaim>();
  const receipts = new Map<string, DeliveryReceipt>();
  let nextSweepAt = -Infinity;

  // Amortised expiry: a full sweep only runs once the earliest live claim can
  // have expired, so a saturated burst of N claims is O(N), not O(N^2).
  function sweep(now: number): void {
    if (now < nextSweepAt) return;
    let earliest = Infinity;
    for (const [id, claim] of claims) {
      if (claim.expiresAt <= now) claims.delete(id);
      else if (claim.expiresAt < earliest) earliest = claim.expiresAt;
    }
    nextSweepAt = earliest;
  }

  function live(key: string, now: number | undefined): DeliveryClaim | undefined {
    const item = claims.get(key);
    if (!item) return undefined;
    if (now !== undefined && Number.isFinite(now) && item.expiresAt <= now) {
      claims.delete(key);
      return undefined;
    }
    return item;
  }

  function record(key: string, outcome: DeliveryOutcome, now: number): void {
    const at = Number.isFinite(now) ? now : 0;
    const prior = receipts.get(key);
    const isAttempt = outcome !== "duplicate_suppressed";
    const next: DeliveryReceipt = prior
      ? {
          ...prior,
          duplicatesSuppressed: prior.duplicatesSuppressed + (isAttempt ? 0 : 1),
          // A suppressed duplicate never overwrites a delivered/failed verdict.
          lastOutcome: isAttempt ? outcome : prior.lastOutcome,
          lastAttemptAt: isAttempt ? at : prior.lastAttemptAt,
          deliveredAt: outcome === "delivered" ? at : prior.deliveredAt
        }
      : {
          key,
          attempts: 0,
          duplicatesSuppressed: isAttempt ? 0 : 1,
          lastOutcome: outcome,
          firstAttemptAt: at,
          lastAttemptAt: at,
          ...(outcome === "delivered" ? { deliveredAt: at } : {})
        };
    receipts.delete(key);
    receipts.set(key, next);
    // Oldest receipt is evicted first; receipts are observability, not a gate.
    while (receipts.size > maxReceipts) {
      const oldest = receipts.keys().next().value as string;
      receipts.delete(oldest);
    }
  }

  function countAttempt(key: string, now: number): void {
    const prior = receipts.get(key);
    const at = Number.isFinite(now) ? now : 0;
    receipts.delete(key);
    receipts.set(key, prior
      ? { ...prior, attempts: prior.attempts + 1, lastAttemptAt: at }
      : { key, attempts: 1, duplicatesSuppressed: 0, lastOutcome: "unknown", firstAttemptAt: at, lastAttemptAt: at });
    while (receipts.size > maxReceipts) receipts.delete(receipts.keys().next().value as string);
  }

  return {
    claim(key, now, ttlMs) {
      if (!key || key.length > MAX_KEY_LENGTH || !Number.isFinite(now) ||
          !Number.isSafeInteger(ttlMs) || ttlMs <= 0) return "duplicate";
      sweep(now);
      if (live(key, now)) {
        record(key, "duplicate_suppressed", now);
        return "duplicate";
      }
      // Saturation fails closed rather than evicting live claims and allowing
      // accidental duplicate delivery.
      if (claims.size >= maxEntries) return "duplicate";
      claims.set(key, { key, expiresAt: now + ttlMs, status: "reserved" });
      if (now + ttlMs < nextSweepAt) nextSweepAt = now + ttlMs;
      countAttempt(key, now);
      return "claimed";
    },
    commit(key, now) {
      const item = live(key, now);
      if (!item || item.status !== "reserved") return false;
      claims.set(key, { ...item, status: "delivered" });
      record(key, "delivered", now ?? item.expiresAt);
      return true;
    },
    release(key, now) {
      const item = live(key, now);
      if (item?.status !== "reserved") return false;
      claims.delete(key);
      record(key, "failed", now ?? Date.now());
      return true;
    },
    markUnknown(key, now) {
      if (live(key, now)?.status === "reserved") record(key, "unknown", now ?? Date.now());
    },
    receipt: (key) => receipts.get(key),
    receipts: () => [...receipts.values()],
    inspect: () => [...claims.values()]
  };
}

export const DELIVERY_RECEIPT_PERMISSION = "admin:metrics" as const;

/**
 * Receipts are operator observability. Viewers are denied; keys are already
 * opaque (recipient key + event id + destination) and contain no payloads.
 */
export function readDeliveryReceiptsAuthorized(
  auth: AuthContext,
  store: DeliveryClaimStore,
  key?: string
): Result<readonly DeliveryReceipt[], "permission_denied" | "receipts_unsupported"> {
  if (!hasPermission(auth.role, DELIVERY_RECEIPT_PERMISSION)) return err("permission_denied");
  if (!store.receipts || !store.receipt) return err("receipts_unsupported");
  if (key !== undefined) {
    const one = store.receipt(key);
    return ok(one ? [one] : []);
  }
  return ok(store.receipts());
}
