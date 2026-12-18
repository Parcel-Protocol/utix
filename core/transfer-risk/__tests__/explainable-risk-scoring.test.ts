/**
 * Explainable Risk Scoring Tests (#572).
 *
 * Covers normal, failure, retry, and authorization paths across both
 * `core/transfer-risk/policy` and `core/policy/risk-scoring`, plus
 * complexity/scaling verification, deterministic ordering, contribution shares,
 * threshold margins, deduplication, and Stellar secret-seed redaction.
 */

import { describe, expect, it } from "vitest";
import type { DomainState, Ticket } from "@/core/invariants/types";
import type { TransferTicketParams } from "@/core/invariants/mutations";
import {
  DEFAULT_TRANSFER_RISK_POLICY,
  assessTransferRisk,
  evaluateExplainableTransferRisk,
  explainRiskAssessment,
  explainRiskAssessmentForActor
} from "../policy";
import type { RiskExplainerActor, TransferRiskAttempt } from "../types";
import {
  assessRisk,
  assessRiskAuthorized,
  isValidRiskScoringConfig,
  RISK_SIGNALS
} from "@/core/policy/risk-scoring";

const NOW = 1_860_000_000_000;

function makeState(overrides: Partial<DomainState> = {}): DomainState {
  const ticket: Ticket = {
    id: "ticket-572",
    eventId: "event-572",
    tierId: "vip",
    ownerAddress: "GAALICE",
    priceStroops: 100_000,
    status: "issued",
    issuedAt: NOW - 86_400_000,
    validFrom: NOW + 3_600_000,
    validUntil: NOW + 7_200_000,
    fraudFlag: false,
    nonce: 0,
    metadataHash: "meta-572"
  };

  return {
    events: new Map([
      [
        "event-572",
        {
          id: "event-572",
          organizerAddress: "GAORG",
          totalCapacity: 500,
          issuedCount: 1,
          status: "active",
          feeBasisPoints: 100
        }
      ]
    ]),
    tickets: new Map([[ticket.id, ticket]]),
    transfers: [],
    processedNonces: new Set(),
    blacklistedAddresses: new Set(),
    ...overrides
  };
}

function makeRequest(overrides: Partial<TransferTicketParams> = {}): TransferTicketParams {
  return {
    id: "xfer-572",
    ticketId: "ticket-572",
    fromAddress: "GAALICE",
    toAddress: "GABOB",
    priceStroops: 100_000,
    organizerFeeStroops: 1_000,
    protocolFeeStroops: 1_000,
    sellerProceedsStroops: 98_000,
    nonce: "nonce-572",
    ...overrides
  };
}

describe("Explainable Risk Scoring (#572)", () => {
  const reviewer: RiskExplainerActor = { role: "reviewer", id: "rev-42" };
  const attendee: RiskExplainerActor = { role: "attendee", id: "att-1" };

  describe("Normal Path", () => {
    it("computes deterministic weight-ordered breakdown, contribution shares, and threshold margins", () => {
      const base = makeState();
      const expiringTicket: Ticket = {
        ...base.tickets.get("ticket-572")!,
        validUntil: NOW + 60_000 // unusual_timing (+25)
      };
      const state = makeState({
        tickets: new Map([["ticket-572", expiringTicket]]),
        transfers: [
          {
            ...makeRequest({ id: "prev-resale", nonce: "n-prev", fromAddress: "GAFIRST", toAddress: "GAALICE" }),
            timestamp: NOW - 60_000 // rapid_resale (+40)
          }
        ]
      });

      const result = evaluateExplainableTransferRisk(state, makeRequest(), reviewer, {
        now: NOW,
        deviceId: "dev-1"
      });

      expect("isSanitized" in result).toBe(false);
      if ("isSanitized" in result) return;

      expect(result.disposition).toBe("review");
      expect(result.score).toBe(65);
      expect(result.decisionBasis).toBe("score_threshold");
      expect(result.thresholdMargin).toEqual({ toReview: 0, toBlock: 15 });
      // Sorted descending by weight: rapid_resale (40) before unusual_timing (25)
      expect(result.explanations.map((e) => e.signal)).toEqual(["rapid_resale", "unusual_timing"]);
      expect(result.explanations[0].contributionShare).toBeCloseTo(40 / 65, 3);
      expect(result.explanations[1].contributionShare).toBeCloseTo(25 / 65, 3);
    });
  });

  describe("Failure Paths", () => {
    it("blocks invalid risk context and marks decisionBasis as invalid_context without leaking thresholds", () => {
      const result = evaluateExplainableTransferRisk(makeState(), makeRequest(), reviewer, {
        now: NOW,
        policy: { ...DEFAULT_TRANSFER_RISK_POLICY, blockScore: 20, reviewScore: 40 }
      });

      expect(result.disposition).toBe("block");
      expect(result.code).toBe("invalid_risk_context");
      expect(result.summary).not.toContain("reviewScore");
      if (!("isSanitized" in result)) {
        expect(result.decisionBasis).toBe("invalid_context");
        expect(result.explanations).toEqual([]);
      }
    });

    it("clamps negative and NaN signal weights to 0 and deduplicates repeated signal IDs", () => {
      const assessment = assessRisk([
        { id: "high_value_transfer", name: "High-value transfer", fired: true, maxScore: 40, explanation: "High amount" },
        { id: "high_value_transfer", name: "High-value transfer", fired: true, maxScore: 55, explanation: "Higher amount" },
        { id: "tampered_negative", name: "Negative weight", fired: true, maxScore: -100, explanation: "Should not reduce" },
        { id: "nan_weight", name: "NaN weight", fired: true, maxScore: Number.NaN, explanation: "Invalid" }
      ]);

      expect(assessment.score).toBe(55);
      expect(assessment.signals).toHaveLength(3);
      expect(assessment.signals[0].id).toBe("high_value_transfer");
      expect(assessment.signals[0].score).toBe(55);
    });

    it("redacts Stellar secret seeds accidentally passed into risk signal context", () => {
      const secretSeed = "S" + "B".repeat(55);
      const assessment = assessRisk([
        {
          id: "suspicious_memo",
          name: "Suspicious memo",
          fired: true,
          maxScore: 40,
          explanation: "Observed payload {payload} repeated {payload}",
          context: { payload: secretSeed }
        }
      ]);

      expect(assessment.signals[0].explanation).toBe("Observed payload [REDACTED] repeated [REDACTED]");
      expect(assessment.signals[0].explanation).not.toContain(secretSeed);
    });

    it("validates threshold ordering and falls back safely on invalid risk scoring config", () => {
      expect(isValidRiskScoringConfig({ thresholds: { medium: 30, high: 60, critical: 80 } })).toBe(true);
      expect(isValidRiskScoringConfig({ thresholds: { medium: 70, high: 60, critical: 80 } })).toBe(false);
      expect(isValidRiskScoringConfig({ thresholds: { medium: -1, high: 60, critical: 80 } })).toBe(false);

      const fallback = assessRisk(
        [{ ...RISK_SIGNALS.highValueTransfer(5000), fired: true }],
        { thresholds: { medium: 90, high: 50, critical: 10 } }
      );
      // Falls back to default medium=30 threshold
      expect(fallback.level).toBe("medium");
    });
  });

  describe("Retry Path", () => {
    it("escalates repeated retry attempts and honors exact approved retry override", () => {
      const repeatedAttempts: TransferRiskAttempt[] = Array.from({ length: 5 }, (_, i) => ({
        id: `retry-${i}`,
        request: makeRequest({ id: `retry-${i}`, nonce: `retry-nonce-${i}` }),
        ticketVersion: 0,
        submittedAt: NOW - 5_000 + i * 100,
        status: "completed",
        score: 0,
        signals: [],
        deviceId: "dev-1"
      }));

      const escalated = evaluateExplainableTransferRisk(
        makeState({ transferRisk: { attempts: repeatedAttempts, audit: [] } }),
        makeRequest(),
        reviewer,
        { now: NOW, deviceId: "dev-1" }
      );

      expect(escalated.disposition).toBe("review");
      if (!("isSanitized" in escalated)) {
        expect(escalated.signals).toContain("repeated_attempts");
        expect(escalated.explanations[0].signal).toBe("repeated_attempts");
      }

      // Now simulate an approved exact retry
      const approvedAttempt: TransferRiskAttempt = {
        id: "xfer-572",
        request: makeRequest(),
        ticketVersion: 0,
        submittedAt: NOW - 1_000,
        status: "approved",
        score: 40,
        signals: ["repeated_attempts"],
        deviceId: "dev-1"
      };
      const approved = evaluateExplainableTransferRisk(
        makeState({ transferRisk: { attempts: [approvedAttempt], audit: [] } }),
        makeRequest(),
        reviewer,
        { now: NOW, deviceId: "dev-1" }
      );

      expect(approved.disposition).toBe("allow");
      expect(approved.code).toBe("transfer_approved");
      if (!("isSanitized" in approved)) {
        expect(approved.decisionBasis).toBe("approved_override");
      }
    });
  });

  describe("Authorization Path", () => {
    it("fails closed to sanitized view for attendees and privileged roles with blank IDs", () => {
      const assessment = assessTransferRisk(makeState(), makeRequest(), { now: NOW });

      const forAttendee = explainRiskAssessmentForActor(assessment, attendee);
      expect("isSanitized" in forAttendee).toBe(true);
      expect("policyThresholds" in forAttendee).toBe(false);

      const forBlankMaintainer = explainRiskAssessmentForActor(assessment, {
        role: "maintainer",
        id: "   "
      });
      expect("isSanitized" in forBlankMaintainer).toBe(true);

      const policySanitized = assessRiskAuthorized(
        [{ ...RISK_SIGNALS.highValueTransfer(2000), fired: true }],
        { role: "anonymous" }
      );
      expect("isSanitized" in policySanitized).toBe(true);
      expect("score" in policySanitized).toBe(false);

      const policyPrivileged = assessRiskAuthorized(
        [{ ...RISK_SIGNALS.highValueTransfer(2000), fired: true }],
        { role: "maintainer", id: "m-1" }
      );
      expect("isSanitized" in policyPrivileged).toBe(false);
      if (!("isSanitized" in policyPrivileged)) {
        expect(policyPrivileged.score).toBe(30);
      }
    });
  });

  describe("Single-Pass Complexity & Scaling", () => {
    it("evaluates large transfer and attempt histories accurately in a single linear pass", () => {
      const transfers = Array.from({ length: 10_000 }, (_, i) => ({
        ...makeRequest({
          id: `t-${i}`,
          nonce: `tn-${i}`,
          ticketId: `other-ticket-${i}`,
          toAddress: i < 5 ? "GABOB" : `GAOTHER-${i}`
        }),
        timestamp: NOW - 10_000
      }));
      const attempts: TransferRiskAttempt[] = Array.from({ length: 10_000 }, (_, i) => ({
        id: `a-${i}`,
        request: makeRequest({
          id: `a-${i}`,
          nonce: `an-${i}`,
          ticketId: `other-ticket-${i}`,
          fromAddress: i < 5 ? "GAALICE" : `GAOTHER-${i}`
        }),
        ticketVersion: 0,
        submittedAt: NOW - 5_000 + i,
        status: "completed",
        score: 0,
        signals: [],
        deviceId: i < 5 ? `dev-${i}` : "dev-other"
      }));

      const started = performance.now();
      const assessment = assessTransferRisk(
        makeState({ transfers, transferRisk: { attempts, audit: [] } }),
        makeRequest(),
        { now: NOW, deviceId: "dev-current" }
      );
      const elapsedMs = performance.now() - started;

      expect(assessment.disposition).toBe("block");
      expect(assessment.signals).toEqual(
        expect.arrayContaining(["device_changes", "recipient_pattern", "repeated_attempts"])
      );
      const explained = explainRiskAssessment(assessment, DEFAULT_TRANSFER_RISK_POLICY);
      expect(explained.explanations).toHaveLength(3);
      // Sanity bound proving single-pass O(T + A + D log D) performance
      expect(elapsedMs).toBeLessThan(250);
    });
  });
});
