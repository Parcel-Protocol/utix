import { describe, expect, it } from "vitest";
import {
  consumeCapabilityGrant,
  createMemoryCapabilityStore,
  executeWithCapability,
  issueCapabilityGrant,
  revokeCapabilityGrant,
  verifyCapabilityGrant
} from "../capabilities";

describe("expiring capability grants for sensitive actions (#434, #594)", () => {
  const maintainer = { id: "maint-1", role: "maintainer" as const };
  const granteeUser = "operator-99";
  const sensitiveAction = "admin:emergency_recovery";

  describe("normal path", () => {
    it("issues, verifies, and consumes single-use capability grant before expiry", () => {
      const store = createMemoryCapabilityStore();

      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        maxUses: 2,
        actorRole: maintainer.role
      });

      expect(issueRes.ok).toBe(true);
      if (!issueRes.ok) return;

      const grantId = issueRes.value.id;

      // Verify unconsumed grant
      const checkRes = verifyCapabilityGrant(store, {
        id: grantId,
        grantee: granteeUser,
        capability: sensitiveAction
      });
      expect(checkRes.ok).toBe(true);

      // Consume first use
      const consume1 = consumeCapabilityGrant(store, {
        id: grantId,
        grantee: granteeUser,
        capability: sensitiveAction
      });
      expect(consume1.ok).toBe(true);
      if (consume1.ok) {
        expect(consume1.value.remainingUses).toBe(1);
      }

      // Consume second use
      const consume2 = consumeCapabilityGrant(store, {
        id: grantId,
        grantee: granteeUser,
        capability: sensitiveAction
      });
      expect(consume2.ok).toBe(true);
      if (consume2.ok) {
        expect(consume2.value.remainingUses).toBe(0);
      }
    });
  });

  describe("failure & expiry path", () => {
    it("rejects unauthorized grant issuance from non-maintainer role", () => {
      const store = createMemoryCapabilityStore();

      const res = issueCapabilityGrant(store, {
        grantor: "untrusted-user",
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        actorRole: "viewer"
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("grantor_unauthorized");
      }
    });

    it("rejects expired capability grants", () => {
      const store = createMemoryCapabilityStore();

      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 100, // 100ms
        actorRole: maintainer.role,
        now: "2026-01-01T00:00:00.000Z"
      });

      expect(issueRes.ok).toBe(true);
      if (!issueRes.ok) return;

      // Expiration is inclusive: a grant cannot be used at expiresAt.
      const verifyRes = verifyCapabilityGrant(store, {
        id: issueRes.value.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        now: "2026-01-01T00:00:00.100Z"
      });

      expect(verifyRes.ok).toBe(false);
      if (!verifyRes.ok) {
        expect(verifyRes.code).toBe("capability_expired");
      }
    });

    it("rejects exhausted capability grants", () => {
      const store = createMemoryCapabilityStore();

      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        maxUses: 1,
        actorRole: maintainer.role
      });
      if (!issueRes.ok) return;

      // Consume the single allowed use
      consumeCapabilityGrant(store, {
        id: issueRes.value.id,
        grantee: granteeUser,
        capability: sensitiveAction
      });

      // Attempt second consume
      const res = consumeCapabilityGrant(store, {
        id: issueRes.value.id,
        grantee: granteeUser,
        capability: sensitiveAction
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("capability_exhausted");
      }
    });

    it("immediately refuses revoked grants", () => {
      const store = createMemoryCapabilityStore();

      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        actorRole: maintainer.role
      });
      if (!issueRes.ok) return;

      const revokeRes = revokeCapabilityGrant(store, {
        id: issueRes.value.id,
        actor: maintainer,
        reason: "Security rotation"
      });
      expect(revokeRes.ok).toBe(true);

      const check = verifyCapabilityGrant(store, {
        id: issueRes.value.id,
        grantee: granteeUser,
        capability: sensitiveAction
      });

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe("capability_revoked");
      }
    });
  });

  describe("retry & execution wrapper path", () => {
    it("preserves capability token when operation fails transiently then succeeds", async () => {
      const store = createMemoryCapabilityStore();

      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        maxUses: 1,
        actorRole: maintainer.role
      });
      if (!issueRes.ok) return;

      let runs = 0;
      const result = await executeWithCapability(
        store,
        {
          id: issueRes.value.id,
          grantee: granteeUser,
          capability: sensitiveAction
        },
        async () => {
          runs++;
          if (runs === 1) {
            throw new Error("transient network blip");
          }
          return { executed: true, runCount: runs };
        },
        { maxRetries: 2, retryDelayMs: 5 }
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.executed).toBe(true);
        expect(result.value.runCount).toBe(2);
      }

      // Check that the single use token was consumed exactly once upon success
      const grant = store.get(issueRes.value.id);
      expect(grant?.remainingUses).toBe(0);
    });
    it("keeps the grant usable when every retry fails (#494)", async () => {
      const store = createMemoryCapabilityStore();
      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        maxUses: 1,
        actorRole: maintainer.role
      });
      if (!issueRes.ok) throw new Error("issue failed");

      let runs = 0;
      const result = await executeWithCapability(
        store,
        { id: issueRes.value.id, grantee: granteeUser, capability: sensitiveAction },
        async () => {
          runs++;
          throw new Error("downstream unavailable");
        },
        { maxRetries: 2 }
      );

      expect(result.ok).toBe(false);
      expect(runs).toBe(3);
      expect(store.get(issueRes.value.id)?.remainingUses).toBe(1);
    });
  });

  describe("authorization path (#494)", () => {
    it("never runs the action for a different grantee or capability", async () => {
      const store = createMemoryCapabilityStore();
      const issueRes = issueCapabilityGrant(store, {
        grantor: maintainer.id,
        grantee: granteeUser,
        capability: sensitiveAction,
        ttlMs: 60_000,
        maxUses: 1,
        actorRole: maintainer.role
      });
      if (!issueRes.ok) throw new Error("issue failed");

      let runs = 0;
      const action = async () => {
        runs++;
        return true;
      };
      const wrongUser = await executeWithCapability(
        store,
        { id: issueRes.value.id, grantee: "intruder", capability: sensitiveAction },
        action
      );
      const wrongCap = await executeWithCapability(
        store,
        { id: issueRes.value.id, grantee: granteeUser, capability: "admin:other" },
        action
      );

      expect(wrongUser.ok).toBe(false);
      if (!wrongUser.ok) expect(wrongUser.code).toBe("capability_unauthorized");
      expect(wrongCap.ok).toBe(false);
      if (!wrongCap.ok) expect(wrongCap.code).toBe("capability_unauthorized");
      expect(runs).toBe(0);
      expect(store.get(issueRes.value.id)?.remainingUses).toBe(1);
    });
  });
});
