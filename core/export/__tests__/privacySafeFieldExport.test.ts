import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { EXPORT_CURRENT_SCHEMA_VERSION, type ExportActor } from "../exporter";
import {
  MASK_PLACEHOLDER,
  applyFieldPolicyDeep,
  buildFieldPolicy,
  exportPrivacySafeFieldAuthorizedBatch
} from "../permission-export";

const USER: ExportActor = { kind: "user", id: "user:alice", permissions: [] };
const FINANCE_USER: ExportActor = { kind: "user", id: "user:bob", permissions: ["export:finance"] };
const MAINTAINER: ExportActor = { kind: "maintainer", id: "maintainer:ada" };

const SAMPLE_RECORDS = [
  {
    id: "exp-1",
    amount: "250.00",
    memo: "Seed SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA5555 leaked",
    customer: {
      name: "Alice",
      ipAddress: "203.0.113.42",
      sessionToken: "tok_secret_123"
    },
    events: [{ traceId: "tr-1", label: "submitted" }]
  }
];

describe("Issue #517: Privacy-safe field-authorized exports", () => {
  describe("normal path: recursive redaction, dot-path rules, and secret scrubbing", () => {
    it("redacts nested fields by leaf and dot-path and scrubs embedded Stellar seeds", () => {
      const res = exportPrivacySafeFieldAuthorizedBatch({
        actor: USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: SAMPLE_RECORDS,
        extraRules: [{ field: "customer.name", minScope: "maintainer", onDenied: "mask" }],
        now: 1_700_000_000_000
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const exported = res.value.records[0] as Record<string, unknown>;
      expect(exported.memo).toBe("Seed [REDACTED] leaked");
      expect((exported.customer as Record<string, unknown>).name).toBe(MASK_PLACEHOLDER);
      expect((exported.customer as Record<string, unknown>).ipAddress).toBe(MASK_PLACEHOLDER);
      expect((exported.customer as Record<string, unknown>).sessionToken).toBeUndefined();
      expect((exported.events as Array<Record<string, unknown>>)[0].traceId).toBeUndefined();
      expect(res.value.redactedFields).toEqual([
        "customer.ipAddress",
        "customer.name",
        "customer.sessionToken",
        "events.traceId"
      ]);
      expect(res.value.exportDigest).toMatch(/^[0-9a-f]{64}$/);
    });

    it("grants fields gated by explicit permissions while still protecting maintainer-only fields", () => {
      const records = [
        { id: "exp-2", taxId: "TAX-99", ipAddress: "198.51.100.2" }
      ];
      const res = exportPrivacySafeFieldAuthorizedBatch({
        actor: FINANCE_USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records,
        extraRules: [{ field: "taxId", requiredPermissions: ["export:finance"], onDenied: "omit" }],
        now: 1_700_000_000_000
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.records[0]).toEqual({ id: "exp-2", taxId: "TAX-99", ipAddress: MASK_PLACEHOLDER });
    });

    it("does not mutate input records during deep policy application", () => {
      const policy = buildFieldPolicy(USER, "own");
      const snapshot = JSON.stringify(SAMPLE_RECORDS);
      applyFieldPolicyDeep(SAMPLE_RECORDS[0], policy);
      expect(JSON.stringify(SAMPLE_RECORDS)).toBe(snapshot);
    });
  });

  describe("failure and fail-closed rollback paths", () => {
    it("rejects unsupported schema, empty sources, and invalid projections", () => {
      expect(
        exportPrivacySafeFieldAuthorizedBatch({
          actor: MAINTAINER,
          scope: "maintainer",
          schemaVersion: "0.9",
          records: SAMPLE_RECORDS
        })
      ).toMatchObject({ ok: false, code: "schema_unsupported" });

      expect(
        exportPrivacySafeFieldAuthorizedBatch({
          actor: MAINTAINER,
          scope: "maintainer",
          schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
          records: []
        })
      ).toMatchObject({ ok: false, code: "empty_source" });

      expect(
        exportPrivacySafeFieldAuthorizedBatch({
          actor: MAINTAINER,
          scope: "maintainer",
          schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
          records: SAMPLE_RECORDS,
          fields: ["__proto__"]
        })
      ).toMatchObject({ ok: false, code: "export_invalid_request" });
    });

    it("fails closed with zero partial records when an error rule triggers on a later record", () => {
      const records = [
        { id: "ok-1", safe: true },
        { id: "bad-2", nested: { secretKey: "S123" } }
      ];
      const res = exportPrivacySafeFieldAuthorizedBatch({
        actor: USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records,
        extraRules: [{ field: "nested.secretKey", minScope: "maintainer", onDenied: "error" }]
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("field_authorization_denied");
        expect(res.detail).toContain("nested.secretKey");
      }
    });
  });

  describe("retry path: deterministic digest and output invariance", () => {
    it("produces identical records, decisions, and exportDigest on retry with fixed clock", () => {
      const req = {
        actor: USER,
        scope: "own" as const,
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: SAMPLE_RECORDS,
        now: 1_700_000_000_000
      };
      expect(exportPrivacySafeFieldAuthorizedBatch(req)).toEqual(
        exportPrivacySafeFieldAuthorizedBatch(req)
      );
    });
  });

  describe("authorization path: scope escalation and strict projection refusal", () => {
    it("denies user requesting maintainer scope or strict projection of restricted fields", () => {
      expect(
        exportPrivacySafeFieldAuthorizedBatch({
          actor: USER,
          scope: "maintainer",
          schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
          records: SAMPLE_RECORDS
        })
      ).toMatchObject({ ok: false, code: "export_denied" });

      expect(
        exportPrivacySafeFieldAuthorizedBatch({
          actor: USER,
          scope: "own",
          schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
          records: SAMPLE_RECORDS,
          fields: ["id", "sessionToken"],
          strictProjection: true
        })
      ).toMatchObject({ ok: false, code: "field_authorization_denied" });
    });
  });
});

describe("Issue #568: Privacy-safe field-authorized export hardening", () => {
  // Exact SEP-23 lengths: real SDK Keypair seed/pubkey (56 chars) and 69-char M... muxed account containing 'S' early.
  const REAL_KEYPAIR = Keypair.random();
  const VALID_SEED_56 = REAL_KEYPAIR.secret();
  const VALID_PUBKEY_56 = REAL_KEYPAIR.publicKey();
  const VALID_MUXED_WITH_S_69 = "MAAAAS" + "C".repeat(63);

  describe("normal path: nested dot-path projection, credential scrubbing, and SEP-23 accuracy", () => {
    it("projects nested dot-paths safely and ignores prototype properties", () => {
      const res = exportPrivacySafeFieldAuthorizedBatch({
        actor: MAINTAINER,
        scope: "maintainer",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: [
          {
            id: "tx-1",
            customer: { name: "Alice", tier: "pro", ipAddress: "198.51.100.1" },
            unused: "drop-me"
          }
        ],
        fields: ["id", "customer.name", "toString"],
        now: 1_700_000_000_000
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.records[0]).toEqual({ id: "tx-1", customer: { name: "Alice" } });
      expect(Object.prototype.hasOwnProperty.call(res.value.records[0], "toString")).toBe(false);
    });

    it("scrubs 56-char Stellar secret seeds and unruled credential keys while preserving public/muxed addresses", () => {
      const res = exportPrivacySafeFieldAuthorizedBatch({
        actor: USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: [
          {
            id: "tx-sep23",
            publicKey: VALID_PUBKEY_56,
            muxedDestination: VALID_MUXED_WITH_S_69,
            paging_token: "1234567890123456",
            memo: `Leaked ${VALID_SEED_56} and Bearer tok_abc.123`,
            nested: { password: "plain-password", apiKey: "sk_live_999", accessToken: "at_live_1" }
          }
        ],
        preserveMuxedAddresses: true,
        now: 1_700_000_000_000
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const out = res.value.records[0] as Record<string, unknown>;
      expect(out.publicKey).toBe(VALID_PUBKEY_56);
      expect(out.muxedDestination).toBe(VALID_MUXED_WITH_S_69);
      expect(out.paging_token).toBe("1234567890123456");
      expect(out.memo).toBe("Leaked [REDACTED] and [REDACTED]");
      expect((out.nested as Record<string, unknown>).password).toBe(MASK_PLACEHOLDER);
      expect((out.nested as Record<string, unknown>).apiKey).toBe(MASK_PLACEHOLDER);
      expect((out.nested as Record<string, unknown>).accessToken).toBe(MASK_PLACEHOLDER);
      expect(res.value.redactedFields).toEqual([
        "nested.accessToken",
        "nested.apiKey",
        "nested.password"
      ]);
    });
  });

  describe("failure paths: nested prototype pollution and circular graphs", () => {
    it("rejects unsafe or malformed dot-path segments in projection", () => {
      for (const bad of [["customer.__proto__"], ["a..b"], ["customer.constructor"], [".id"]]) {
        expect(
          exportPrivacySafeFieldAuthorizedBatch({
            actor: MAINTAINER,
            scope: "maintainer",
            schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
            records: [{ id: "1" }],
            fields: bad
          })
        ).toMatchObject({ ok: false, code: "export_invalid_request" });
      }
    });

    it("terminates cycles with [CIRCULAR] in linear time while preserving shared acyclic references", () => {
      const shared = { asset: "XLM" };
      const cyclic: Record<string, unknown> = { id: "cyc-1", left: shared, right: shared };
      cyclic.self = cyclic;

      const res = exportPrivacySafeFieldAuthorizedBatch({
        actor: USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: [cyclic],
        now: 1_700_000_000_000
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.records[0]).toEqual({
        id: "cyc-1",
        left: { asset: "XLM" },
        right: { asset: "XLM" },
        self: "[CIRCULAR]"
      });
    });
  });

  describe("retry path: canonical digest invariance across key ordering", () => {
    it("produces byte-identical exportDigest regardless of input key insertion order", () => {
      const a = exportPrivacySafeFieldAuthorizedBatch({
        actor: USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: [{ id: "1", amount: "10", meta: { b: 2, a: 1 } }],
        now: 1_700_000_000_000
      });
      const b = exportPrivacySafeFieldAuthorizedBatch({
        actor: USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records: [{ amount: "10", id: "1", meta: { a: 1, b: 2 } }],
        now: 1_700_000_000_000
      });

      expect(a.ok && b.ok).toBe(true);
      if (!a.ok || !b.ok) return;
      expect(a.value.exportDigest).toBe(b.value.exportDigest);
    });
  });

  describe("authorization path: strict nested projection and permission override", () => {
    it("refuses unauthorized nested dot-paths in strictProjection mode and allows permitted actors", () => {
      const records = [{ id: "1", customer: { ipAddress: "203.0.113.9", name: "Bob" } }];

      expect(
        exportPrivacySafeFieldAuthorizedBatch({
          actor: USER,
          scope: "own",
          schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
          records,
          fields: ["id", "customer.ipAddress"],
          strictProjection: true
        })
      ).toMatchObject({ ok: false, code: "field_authorization_denied" });

      const allowed = exportPrivacySafeFieldAuthorizedBatch({
        actor: FINANCE_USER,
        scope: "own",
        schemaVersion: EXPORT_CURRENT_SCHEMA_VERSION,
        records,
        fields: ["id", "customer.ipAddress"],
        extraRules: [
          {
            field: "customer.ipAddress",
            minScope: "maintainer",
            requiredPermissions: ["export:finance"],
            onDenied: "error"
          }
        ],
        strictProjection: true,
        now: 1_700_000_000_000
      });

      expect(allowed.ok).toBe(true);
      if (!allowed.ok) return;
      expect(allowed.value.records[0]).toEqual({
        id: "1",
        customer: { ipAddress: "203.0.113.9" }
      });
    });
  });
});
