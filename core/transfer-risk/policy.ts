import type { DomainState } from "@/core/invariants/types";
import type { TransferTicketParams } from "@/core/invariants/mutations";
import type {
  ExplainableRiskAssessment,
  RiskDecisionBasis,
  RiskExplainerActor,
  RiskSignal,
  RiskSignalExplanation,
  SanitizedExplainableRiskAssessment,
  TransferRiskAssessment,
  TransferRiskContext,
  TransferRiskPolicy
} from "./types";

export const DEFAULT_TRANSFER_RISK_POLICY: TransferRiskPolicy = Object.freeze({
  rapidResaleMs: 5 * 60_000,
  deviceWindowMs: 60 * 60_000,
  maxDeviceChanges: 3,
  recipientWindowMs: 60 * 60_000,
  maxRecipientTransfers: 5,
  lateTransferMs: 10 * 60_000,
  retryWindowMs: 10 * 60_000,
  maxAttempts: 5,
  weights: Object.freeze({ rapid_resale: 40, device_changes: 30, recipient_pattern: 40, unusual_timing: 25, repeated_attempts: 40 }),
  reviewScore: 40,
  blockScore: 80
});

export function validRiskContext(context: TransferRiskContext): boolean {
  const policy = context.policy ?? DEFAULT_TRANSFER_RISK_POLICY;
  const numbers = [policy.rapidResaleMs, policy.deviceWindowMs, policy.maxDeviceChanges, policy.recipientWindowMs,
    policy.maxRecipientTransfers, policy.lateTransferMs, policy.retryWindowMs, policy.maxAttempts,
    policy.reviewScore, policy.blockScore, ...Object.values(policy.weights ?? {})];
  return numbers.every((value) => Number.isSafeInteger(value) && value > 0) &&
    Object.values(policy.weights ?? {}).every((value) => value <= 1_000_000) &&
    Object.keys(DEFAULT_TRANSFER_RISK_POLICY.weights).every((key) => Object.hasOwn(policy.weights ?? {}, key)) &&
    policy.blockScore > policy.reviewScore &&
    (context.now === undefined || (Number.isSafeInteger(context.now) && context.now >= 0)) &&
    (context.deviceId === undefined || /^[a-zA-Z0-9:_-]{1,128}$/.test(context.deviceId));
}

/** Bind approval and idempotency to every value-bearing field, not just an ID. */
export function sameTransfer(a: TransferTicketParams, b: TransferTicketParams): boolean {
  return a.id === b.id && a.ticketId === b.ticketId && a.fromAddress === b.fromAddress && a.toAddress === b.toAddress &&
    a.nonce === b.nonce && a.priceStroops === b.priceStroops && a.organizerFeeStroops === b.organizerFeeStroops &&
    a.protocolFeeStroops === b.protocolFeeStroops && a.sellerProceedsStroops === b.sellerProceedsStroops;
}

/**
 * Assesses transfer risk in O(T + A + D log D) time and O(D) auxiliary space,
 * where T = |state.transfers|, A = |attempts|, and D <= A is the count of
 * fresh actor attempts carrying a deviceId (single pass over transfers and
 * single pass over attempts, avoiding intermediate O(T + A) filtered arrays).
 */
export function assessTransferRisk(state: DomainState, request: TransferTicketParams, context: TransferRiskContext = {}): TransferRiskAssessment {
  if (!validRiskContext(context)) return { disposition: "block", score: 0, signals: [], code: "invalid_risk_context" };
  const now = context.now ?? Date.now();
  const policy = context.policy ?? DEFAULT_TRANSFER_RISK_POLICY;
  const ticket = state.tickets.get(request.ticketId);
  if (!ticket) return { disposition: "block", score: 0, signals: [], code: "transfer_blocked" };

  const attempts = state.transferRisk?.attempts ?? [];
  const fresh = (time: number, window: number) => time <= now && now - time <= window;

  // Single O(A) pass over attempts
  const freshActorDevices: Array<{ submittedAt: number; deviceId: string }> = [];
  let recentActorAttempts = 0;
  let hasActiveRejected = false;
  let hasActiveBlocked = false;
  let hasActiveReviewOrApproved = false;
  let hasExactApproved = false;

  for (let i = 0; i < attempts.length; i += 1) {
    const attempt = attempts[i];

    // Idempotency & version-binding guard
    if (attempt.id === request.id || attempt.request.nonce === request.nonce) {
      if (!sameTransfer(attempt.request, request) || attempt.ticketVersion !== ticket.nonce) {
        return { disposition: "block", score: 0, signals: [], code: "transfer_blocked" };
      }
    }

    if (attempt.request.fromAddress === request.fromAddress) {
      if (attempt.deviceId !== undefined && fresh(attempt.submittedAt, policy.deviceWindowMs)) {
        freshActorDevices.push({ submittedAt: attempt.submittedAt, deviceId: attempt.deviceId });
      }
      if (fresh(attempt.submittedAt, policy.retryWindowMs)) {
        recentActorAttempts += 1;
      }
    }

    // Decisions reserve a particular ownership version: changing nonce/recipient/ID cannot bypass review.
    if (attempt.request.ticketId === ticket.id && attempt.ticketVersion === ticket.nonce) {
      if (attempt.status === "rejected") hasActiveRejected = true;
      else if (attempt.status === "blocked") hasActiveBlocked = true;
      else if (attempt.status === "approved") {
        hasActiveReviewOrApproved = true;
        if (sameTransfer(attempt.request, request)) hasExactApproved = true;
      } else if (attempt.status === "review_required") {
        hasActiveReviewOrApproved = true;
      }
    }
  }

  // Single O(T) pass over historical transfers
  let hasRapidResale = false;
  let recentRecipientTransfers = 0;
  for (let i = 0; i < state.transfers.length; i += 1) {
    const transfer = state.transfers[i];
    if (!hasRapidResale && transfer.ticketId === ticket.id && fresh(transfer.timestamp, policy.rapidResaleMs)) {
      hasRapidResale = true;
    }
    if (transfer.toAddress === request.toAddress && fresh(transfer.timestamp, policy.recipientWindowMs)) {
      recentRecipientTransfers += 1;
    }
  }

  // O(D log D) sort only over fresh actor device events
  freshActorDevices.sort((left, right) => left.submittedAt - right.submittedAt);
  let changes = 0;
  let previousDevice: string | undefined;
  for (let i = 0; i < freshActorDevices.length; i += 1) {
    const currentDevice = freshActorDevices[i].deviceId;
    if (previousDevice !== undefined && currentDevice !== previousDevice) changes += 1;
    previousDevice = currentDevice;
  }
  if (context.deviceId !== undefined) {
    if (previousDevice !== undefined && context.deviceId !== previousDevice) changes += 1;
  }

  const signals: RiskSignal[] = [];
  if (hasRapidResale) signals.push("rapid_resale");
  if (changes >= policy.maxDeviceChanges) signals.push("device_changes");
  if (recentRecipientTransfers >= policy.maxRecipientTransfers) signals.push("recipient_pattern");
  if (ticket.validUntil >= now && ticket.validUntil - now <= policy.lateTransferMs) signals.push("unusual_timing");
  if (recentActorAttempts >= policy.maxAttempts) signals.push("repeated_attempts");

  let score = 0;
  for (let i = 0; i < signals.length; i += 1) {
    score += policy.weights[signals[i]];
  }

  if (hasActiveRejected) return { disposition: "block", score, signals, code: "transfer_rejected" };
  if (hasActiveBlocked || score >= policy.blockScore) return { disposition: "block", score, signals, code: "transfer_blocked" };
  if (hasExactApproved) return { disposition: "allow", score, signals, code: "transfer_approved" };
  if (hasActiveReviewOrApproved || score >= policy.reviewScore) return { disposition: "review", score, signals, code: "transfer_review_required" };
  return { disposition: "allow", score, signals, code: "transfer_completed" };
}

const SIGNAL_DESCRIPTIONS: Record<RiskSignal, string> = {
  rapid_resale: "Ticket was transferred very recently, suggesting a rapid resale pattern.",
  device_changes: "Multiple device fingerprint changes detected within the observation window.",
  recipient_pattern: "Recipient address has received an unusually high number of transfers recently.",
  unusual_timing: "Transfer is occurring close to the ticket's validity expiration.",
  repeated_attempts: "Actor has submitted many transfer attempts within a short retry window."
};

const DISPOSITION_SUMMARIES: Record<TransferRiskAssessment["disposition"], string> = {
  allow: "Risk score is below the review threshold; transfer is allowed.",
  review: "Risk score meets or exceeds the review threshold; manual review is required.",
  block: "Risk score meets or exceeds the block threshold, or a prior rejection/block is active; transfer is blocked."
};

function inferDecisionBasis(
  assessment: TransferRiskAssessment,
  policy: TransferRiskPolicy
): RiskDecisionBasis {
  if (assessment.code === "invalid_risk_context") return "invalid_context";
  if (assessment.code === "transfer_approved") return "approved_override";
  if (
    assessment.code === "transfer_rejected" ||
    (assessment.disposition === "block" && assessment.score < policy.blockScore) ||
    (assessment.disposition === "review" && assessment.score < policy.reviewScore)
  ) {
    return "prior_decision";
  }
  return "score_threshold";
}

/**
 * Produces an explainable risk assessment for high-impact actions (#417, #572).
 *
 * Takes a base `TransferRiskAssessment` and the policy used to compute it, and
 * returns a deterministic weight-ordered per-signal breakdown with contribution
 * shares, threshold margins, human-readable descriptions, and a decision summary.
 *
 * Complexity: O(S log S) time and O(S) space where S <= 5 is the triggered signal count.
 */
export function explainRiskAssessment(
  assessment: TransferRiskAssessment,
  policy: TransferRiskPolicy = DEFAULT_TRANSFER_RISK_POLICY
): ExplainableRiskAssessment {
  if (assessment.code === "invalid_risk_context") {
    return {
      ...assessment,
      explanations: [],
      summary: "Risk context is invalid; policy parameters could not be validated. Transfer blocked.",
      policyThresholds: { reviewScore: policy.reviewScore, blockScore: policy.blockScore },
      thresholdMargin: { toReview: 0, toBlock: 0 },
      decisionBasis: "invalid_context"
    };
  }

  const totalWeight = assessment.signals.reduce((sum, signal) => sum + (policy.weights[signal] ?? 0), 0);

  const explanations: RiskSignalExplanation[] = assessment.signals
    .map((signal) => {
      const weight = policy.weights[signal] ?? 0;
      return {
        signal,
        weight,
        description: SIGNAL_DESCRIPTIONS[signal],
        contributionShare: totalWeight > 0 ? Number((weight / totalWeight).toFixed(4)) : 0
      };
    })
    .sort((left, right) => right.weight - left.weight || left.signal.localeCompare(right.signal));

  const signalBreakdown = explanations.length > 0
    ? explanations.map((e) => `${e.signal} (+${e.weight})`).join(", ")
    : "no risk signals triggered";

  const summary = `${DISPOSITION_SUMMARIES[assessment.disposition]} Score: ${assessment.score}. Signals: ${signalBreakdown}.`;

  return {
    ...assessment,
    explanations,
    summary,
    policyThresholds: { reviewScore: policy.reviewScore, blockScore: policy.blockScore },
    thresholdMargin: {
      toReview: Math.max(0, policy.reviewScore - assessment.score),
      toBlock: Math.max(0, policy.blockScore - assessment.score)
    },
    decisionBasis: inferDecisionBasis(assessment, policy)
  };
}

/**
 * Produces an explainable risk assessment with role-based access control (#461, #572).
 *
 * - Privileged actors ("maintainer", "organizer", "reviewer") with a valid identity:
 *   receive the complete breakdown, including per-signal weights, contribution shares,
 *   policy thresholds, and internal descriptions.
 * - Unprivileged or malformed actors ("attendee", "anonymous", blank id): fail closed
 *   to a sanitized explanation that conveys the outcome without leaking weights or thresholds.
 */
export function explainRiskAssessmentForActor(
  assessment: TransferRiskAssessment,
  actor: RiskExplainerActor,
  policy: TransferRiskPolicy = DEFAULT_TRANSFER_RISK_POLICY
): ExplainableRiskAssessment | SanitizedExplainableRiskAssessment {
  const hasValidIdentity = actor != null && (actor.id === undefined || actor.id.trim().length > 0);
  const isPrivileged =
    hasValidIdentity &&
    (actor.role === "maintainer" || actor.role === "organizer" || actor.role === "reviewer");

  if (isPrivileged) {
    return explainRiskAssessment(assessment, policy);
  }

  // Sanitized view for unprivileged actors
  let sanitizedSummary: string;
  if (assessment.disposition === "allow") {
    sanitizedSummary = "Action permitted under standard security parameters.";
  } else if (assessment.disposition === "review") {
    sanitizedSummary = "Action submitted for administrative review due to elevated risk indicators.";
  } else {
    sanitizedSummary = "Action blocked by automated risk safety policy.";
  }

  return {
    disposition: assessment.disposition,
    code: assessment.code,
    summary: sanitizedSummary,
    signalsCount: assessment.signals.length,
    isSanitized: true
  };
}

/**
 * Single-call vertical slice combining transfer risk assessment and role-scoped
 * explainability (#572). Fails closed on invalid context or unprivileged callers.
 */
export function evaluateExplainableTransferRisk(
  state: DomainState,
  request: TransferTicketParams,
  actor: RiskExplainerActor,
  context: TransferRiskContext = {}
): ExplainableRiskAssessment | SanitizedExplainableRiskAssessment {
  const effectivePolicy = validRiskContext(context)
    ? (context.policy ?? DEFAULT_TRANSFER_RISK_POLICY)
    : DEFAULT_TRANSFER_RISK_POLICY;
  const assessment = assessTransferRisk(state, request, context);
  return explainRiskAssessmentForActor(assessment, actor, effectivePolicy);
}

