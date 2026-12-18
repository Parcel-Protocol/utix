import { beforeEach, describe, expect, it } from "vitest";
import { createIdempotencyStore } from "@/core/idempotency/idempotency";
import { MAX_EXPIRY_MS, MIN_EXPIRY_MS, OwnershipTransferStore } from "../ownership";
import type { OwnershipActor } from "../types";

describe("Issue #509: Ownership transfer acceptance, expiry extension, and authorized sweep", () => {
  let store: OwnershipTransferStore;
  const NOW = 1_700_000_000_000;
  const owner: OwnershipActor = { kind: "user", id: "account:GALICE1234567890" };
  const recipient: OwnershipActor = { kind: "user", id: "account:GBOB1234567890" };
  const stranger: OwnershipActor = { kind: "user", id: "account:GEVE1234567890" };
  const maintainer: OwnershipActor = { kind: "maintainer", id: "maintainer:ADMIN" };
  const service: OwnershipActor = { kind: "service", id: "service:sweeper" };

  beforeEach(() => {
    store = new OwnershipTransferStore(createIdempotencyStore());
  });

  function initiateSample(resourceId = "res-509", expiresInMs = 120_000) {
    const res = store.initiate({
      resourceId,
      resourceType: "ticket",
      currentOwner: owner.id,
      proposedOwner: recipient.id,
      actor: owner,
      expiresInMs,
      now: NOW
    });
    if (!res.ok) throw new Error(`setup failed: ${res.code}`);
    return res.value;
  }

  describe("normal path: expiry snapshot, extension, and acceptance", () => {
    it("reads non-mutating expiry snapshot and allows acceptance after extending deadline", () => {
      const proposal = initiateSample("res-ext", 120_000);

      const snapBefore = store.getTransferExpirySnapshot(proposal.id, NOW + 60_000);
      expect(snapBefore.ok).toBe(true);
      if (snapBefore.ok) {
        expect(snapBefore.value.isExpired).toBe(false);
        expect(snapBefore.value.remainingMs).toBe(60_000);
        expect(snapBefore.value.status).toBe("pending");
      }

      const extended = store.extendExpiry({
        transferId: proposal.id,
        actor: owner,
        expiresInMs: 300_000,
        reason: "Recipient requested extra time",
        now: NOW + 60_000
      });
      expect(extended.ok).toBe(true);
      if (!extended.ok) return;
      expect(new Date(extended.value.expiresAt).getTime()).toBe(NOW + 60_000 + 300_000);

      // Would have expired under original 120s window, succeeds under extended window
      const accepted = store.accept({
        transferId: proposal.id,
        actor: recipient,
        now: NOW + 200_000
      });
      expect(accepted.ok).toBe(true);
      if (accepted.ok) expect(accepted.value.status).toBe("accepted");

      const audit = store.getTransferAuditHistory(proposal.id);
      expect(audit.map((e) => e.action)).toEqual(["proposed", "extended", "accepted"]);
    });

    it("supports recovery by re-initiating a new transfer after expiry or cancellation", () => {
      const first = initiateSample("res-recover", 60_000);
      const expiredSnap = store.getTransferExpirySnapshot(first.id, NOW + 60_000);
      expect(expiredSnap.ok && expiredSnap.value.isExpired).toBe(true);

      const reinitiated = store.initiate({
        resourceId: "res-recover",
        resourceType: "ticket",
        currentOwner: owner.id,
        proposedOwner: recipient.id,
        actor: owner,
        expiresInMs: 120_000,
        now: NOW + 61_000
      });
      expect(reinitiated.ok).toBe(true);
      if (reinitiated.ok) expect(reinitiated.value.id).not.toBe(first.id);
    });
  });

  describe("failure paths: invalid timestamps, bounds, and settled states", () => {
    it("rejects NaN and out-of-range expiry windows or invalid timestamps", () => {
      const nanInit = store.initiate({
        resourceId: "res-nan",
        currentOwner: owner.id,
        proposedOwner: recipient.id,
        actor: owner,
        expiresInMs: Number.NaN,
        now: NOW
      });
      expect(nanInit.ok).toBe(false);
      if (!nanInit.ok) expect(nanInit.code).toBe("invalid_expiry_window");

      const badNow = store.initiate({
        resourceId: "res-bad-now",
        currentOwner: owner.id,
        proposedOwner: recipient.id,
        actor: owner,
        now: new Date("invalid")
      });
      expect(badNow.ok).toBe(false);
      if (!badNow.ok) expect(badNow.code).toBe("invalid_expiry_window");

      const proposal = initiateSample("res-bounds", 120_000);
      const tooShort = store.extendExpiry({
        transferId: proposal.id,
        actor: owner,
        expiresInMs: MIN_EXPIRY_MS - 1,
        now: NOW
      });
      expect(!tooShort.ok && tooShort.code).toBe("invalid_expiry_window");

      const tooLong = store.extendExpiry({
        transferId: proposal.id,
        actor: owner,
        expiresInMs: MAX_EXPIRY_MS + 1,
        now: NOW
      });
      expect(!tooLong.ok && tooLong.code).toBe("invalid_expiry_window");
    });

    it("rejects expiry extension once expired or already settled", () => {
      const p1 = initiateSample("res-exp", 60_000);
      const expRes = store.extendExpiry({
        transferId: p1.id,
        actor: owner,
        expiresInMs: 120_000,
        now: NOW + 60_000
      });
      expect(!expRes.ok && expRes.code).toBe("transfer_expired");

      const p2 = initiateSample("res-settled", 60_000);
      expect(store.accept({ transferId: p2.id, actor: recipient, now: NOW + 1_000 }).ok).toBe(true);
      const settledRes = store.extendExpiry({
        transferId: p2.id,
        actor: owner,
        expiresInMs: 120_000,
        now: NOW + 2_000
      });
      expect(!settledRes.ok && settledRes.code).toBe("transfer_already_settled");
    });
  });

  describe("retry paths: idempotent cancel, reject, and extendExpiry", () => {
    it("replays cancel and reject idempotently and releases keys on failure", () => {
      const p1 = initiateSample("res-cancel-retry", 120_000);
      const deniedCancel = store.cancel({
        transferId: p1.id,
        actor: stranger,
        idempotencyKey: "cancel-key-1",
        now: NOW + 1_000
      });
      expect(!deniedCancel.ok && deniedCancel.code).toBe("unauthorized_not_owner");

      const okCancel = store.cancel({
        transferId: p1.id,
        actor: owner,
        idempotencyKey: "cancel-key-1",
        now: NOW + 2_000
      });
      const replayCancel = store.cancel({
        transferId: p1.id,
        actor: owner,
        idempotencyKey: "cancel-key-1",
        now: NOW + 3_000
      });
      expect(okCancel.ok && replayCancel.ok).toBe(true);
      if (okCancel.ok && replayCancel.ok) {
        expect(replayCancel.value.settledAt).toBe(okCancel.value.settledAt);
      }

      const p2 = initiateSample("res-reject-retry", 120_000);
      const okReject = store.reject({
        transferId: p2.id,
        actor: recipient,
        idempotencyKey: "reject-key-1",
        now: NOW + 2_000
      });
      const replayReject = store.reject({
        transferId: p2.id,
        actor: recipient,
        idempotencyKey: "reject-key-1",
        now: NOW + 4_000
      });
      expect(okReject.ok && replayReject.ok).toBe(true);
      if (okReject.ok && replayReject.ok) {
        expect(replayReject.value.settledAt).toBe(okReject.value.settledAt);
      }
    });

    it("replays extendExpiry idempotently without double-extending", () => {
      const p = initiateSample("res-ext-retry", 120_000);
      const first = store.extendExpiry({
        transferId: p.id,
        actor: owner,
        expiresInMs: 180_000,
        idempotencyKey: "ext-key-1",
        now: NOW + 5_000
      });
      const second = store.extendExpiry({
        transferId: p.id,
        actor: owner,
        expiresInMs: 180_000,
        idempotencyKey: "ext-key-1",
        now: NOW + 25_000
      });
      expect(first.ok && second.ok).toBe(true);
      if (first.ok && second.ok) {
        expect(second.value.expiresAt).toBe(first.value.expiresAt);
      }
      expect(store.getTransferAuditHistory(p.id).filter((e) => e.action === "extended")).toHaveLength(1);
    });
  });

  describe("authorization paths: extension and sweep guards", () => {
    it("denies unauthorized actors from extending expiry or sweeping expired transfers", () => {
      const p = initiateSample("res-auth", 60_000);

      const extByRecipient = store.extendExpiry({
        transferId: p.id,
        actor: recipient,
        expiresInMs: 120_000,
        now: NOW + 1_000
      });
      expect(!extByRecipient.ok && extByRecipient.code).toBe("unauthorized_not_owner");

      const sweepByUser = store.sweepExpiredAuthorized({
        actor: stranger,
        now: NOW + 70_000
      });
      expect(!sweepByUser.ok && sweepByUser.code).toBe("unauthorized_sweep");

      const sweepByService = store.sweepExpiredAuthorized({
        actor: service,
        now: NOW + 70_000
      });
      expect(sweepByService.ok).toBe(true);
      if (sweepByService.ok) {
        expect(sweepByService.value.expiredCount).toBe(1);
        expect(sweepByService.value.expiredIds).toEqual([p.id]);
      }

      const p2 = initiateSample("res-auth-2", 60_000);
      const extByMaintainer = store.extendExpiry({
        transferId: p2.id,
        actor: maintainer,
        expiresInMs: 120_000,
        now: NOW + 75_000
      });
      expect(extByMaintainer.ok).toBe(true);
    });
  });
});
