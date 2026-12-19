import { beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  ACTION_THRESHOLDS,
  MaintainerApprovalManager,
  type HighImpactAction,
} from "../maintainer-approval";

const MAINTAINER_1 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 10));
const MAINTAINER_2 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 20));
const OUTSIDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 30));

function sign(manager: MaintainerApprovalManager, intentId: string, signer: Keypair): void {
  const intent = manager.getIntent(intentId);
  if (!intent) throw new Error(`missing intent ${intentId}`);
  const signature = signer.sign(Buffer.from(intent.intentHash, "hex")).toString("hex");
  manager.signIntent(intentId, signer.publicKey(), signature);
}

function proposeAndApprove(
  manager: MaintainerApprovalManager,
  action: HighImpactAction,
  requestedBy: Keypair,
  signers: Keypair[],
  overrides: { target?: string; parameters?: Record<string, unknown>; reason?: string } = {},
) {
  const intent = manager.proposeIntent({
    action,
    target: overrides.target ?? "sensitive-target",
    parameters: overrides.parameters ?? { enabled: true },
    reason: overrides.reason ?? "authorized maintenance window",
    requestedBy: requestedBy.publicKey(),
    requiredSignatures: ACTION_THRESHOLDS[action],
  });
  for (const signer of signers) sign(manager, intent.id, signer);
  return manager.getIntent(intent.id)!;
}

describe("sensitive action authorization matrix", () => {
  let manager: MaintainerApprovalManager;

  beforeEach(() => {
    manager = new MaintainerApprovalManager();
  });

  const sensitiveActions: HighImpactAction[] = [
    "emergency_killswitch",
    "protocol_rollback",
    "quota_override",
  ];

  it.each(sensitiveActions)(
    "normal path: authorized maintainer executes approved %s action",
    async (action) => {
      const approvers = ACTION_THRESHOLDS[action] === 1 ? [MAINTAINER_1] : [MAINTAINER_1, MAINTAINER_2];
      const intent = proposeAndApprove(manager, action, MAINTAINER_1, approvers, {
        target: `${action}-target`,
        parameters: { scope: action },
      });

      let handled = false;
      const result = await manager.executeProtectedAction(
        {
          action,
          target: `${action}-target`,
          parameters: { scope: action },
          approvalId: intent.id,
          executorPublicKey: MAINTAINER_1.publicKey(),
        },
        async (approved) => {
          handled = true;
          return { action: approved.action, target: approved.target };
        },
        { authorizedMaintainers: [MAINTAINER_1.publicKey(), MAINTAINER_2.publicKey()] },
      );

      expect(handled).toBe(true);
      expect(result.result).toEqual({ action, target: `${action}-target` });
      expect(result.receipt.status).toBe("executed");
      expect(result.receipt.action).toBe(action);
    },
  );

  it("authorization failure: executor outside maintainer allowlist is denied", async () => {
    const intent = proposeAndApprove(manager, "quota_override", MAINTAINER_1, [MAINTAINER_1]);

    await expect(
      manager.executeProtectedAction(
        {
          action: "quota_override",
          target: "sensitive-target",
          parameters: { enabled: true },
          approvalId: intent.id,
          executorPublicKey: OUTSIDER.publicKey(),
        },
        async () => ({ ok: true }),
        { authorizedMaintainers: [MAINTAINER_1.publicKey()] },
      ),
    ).rejects.toThrow(/unauthorized_actor/);

    expect(manager.getIntent(intent.id)?.status).toBe("approved");
  });

  it("authorization failure: requireSignerAsExecutor rejects non-signer executor", async () => {
    const intent = proposeAndApprove(manager, "quota_override", MAINTAINER_1, [MAINTAINER_1]);

    await expect(
      manager.executeProtectedAction(
        {
          action: "quota_override",
          target: "sensitive-target",
          parameters: { enabled: true },
          approvalId: intent.id,
          executorPublicKey: MAINTAINER_2.publicKey(),
        },
        async () => ({ ok: true }),
        { requireSignerAsExecutor: true },
      ),
    ).rejects.toThrow(/unauthorized_actor/);

    expect(manager.getIntent(intent.id)?.status).toBe("approved");
  });

  it("failure path: action/target/parameter mismatches are denied", () => {
    const intent = proposeAndApprove(manager, "admin_config_override", MAINTAINER_1, [MAINTAINER_1, MAINTAINER_2], {
      target: "config-a",
      parameters: { mode: "safe" },
    });

    const base = {
      action: "admin_config_override" as const,
      target: "config-a",
      parameters: { mode: "safe" },
      approvalId: intent.id,
      executorPublicKey: MAINTAINER_1.publicKey(),
    };

    expect(manager.verifyProtectedAction({ ...base, action: "protocol_rollback" }).valid).toBe(false);
    expect(manager.verifyProtectedAction({ ...base, target: "config-b" })).toMatchObject({
      valid: false,
      error: "target_mismatch",
    });
    expect(manager.verifyProtectedAction({ ...base, parameters: { mode: "unsafe" } })).toMatchObject({
      valid: false,
      error: "parameter_mismatch",
    });
  });

  it("failure path: unapproved and expired intents are denied", () => {
    let now = 1_700_000_000_000;
    const clocked = new MaintainerApprovalManager({ now: () => new Date(now) });
    const pending = clocked.proposeIntent({
      action: "dead_letter_purge",
      target: "dead-letter",
      reason: "cleanup",
      requestedBy: MAINTAINER_1.publicKey(),
      requiredSignatures: 1,
      expiresInMs: 1_000,
    });

    expect(
      clocked.verifyProtectedAction({
        action: "dead_letter_purge",
        target: "dead-letter",
        approvalId: pending.id,
        executorPublicKey: MAINTAINER_1.publicKey(),
      }),
    ).toMatchObject({ valid: false, error: "approval_not_ready" });

    const expired = clocked.proposeIntent({
      action: "dead_letter_purge",
      target: "dead-letter-expired",
      reason: "cleanup expired",
      requestedBy: MAINTAINER_1.publicKey(),
      requiredSignatures: 1,
      expiresInMs: 1_000,
    });
    sign(clocked, expired.id, MAINTAINER_1);
    now += 2_000;
    expect(
      clocked.verifyProtectedAction({
        action: "dead_letter_purge",
        target: "dead-letter-expired",
        approvalId: expired.id,
        executorPublicKey: MAINTAINER_1.publicKey(),
      }),
    ).toMatchObject({ valid: false, error: "approval_expired" });
  });

  it("retry path: replay after successful execution is denied (no duplicate side effect)", async () => {
    const intent = proposeAndApprove(manager, "fraud_lock_quarantine", MAINTAINER_1, [MAINTAINER_1], {
      target: "account-GABC",
      parameters: { reason: "fraud" },
    });

    let sideEffects = 0;
    const request = {
      action: "fraud_lock_quarantine" as const,
      target: "account-GABC",
      parameters: { reason: "fraud" },
      approvalId: intent.id,
      executorPublicKey: MAINTAINER_1.publicKey(),
    };

    const first = await manager.executeProtectedAction(request, async () => {
      sideEffects += 1;
      return { quarantined: true };
    });
    expect(first.receipt.status).toBe("executed");

    await expect(
      manager.executeProtectedAction(request, async () => {
        sideEffects += 1;
        return { quarantined: true };
      }),
    ).rejects.toThrow(/already_executed/);

    expect(sideEffects).toBe(1);
  });
});
