/**
 * Explainable risk scoring for suspicious high-impact actions (#276).
 *
 * Evaluates actions (transfers, redemptions, bulk operations) against
 * configurable risk signals and produces a composite score (0-100) with
 * a per-signal breakdown explaining why the score is what it is.
 *
 * Signals are additive with configurable weights. The final score is
 * clamped to [0, 100] and mapped to a risk level.
 */

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface RiskSignal {
  /** Signal identifier. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Score contribution (0-100). */
  score: number;
  /** Why this signal fired. */
  explanation: string;
}

export interface RiskAssessment {
  /** Composite score 0-100. */
  score: number;
  /** Risk level based on score. */
  level: RiskLevel;
  /** Individual signals that contributed to the score. */
  signals: RiskSignal[];
  /** Human-readable summary of the assessment. */
  explanation: string;
  /** ISO timestamp of the assessment. */
  assessedAt: string;
}

export interface RiskSignalInput {
  /** Unique signal ID. */
  id: string;
  /** Display name. */
  name: string;
  /** Whether this signal fired (condition matched). */
  fired: boolean;
  /** Score contribution when fired (0-100). */
  maxScore: number;
  /** Explanation template. */
  explanation: string;
  /** Additional context for the explanation. */
  context?: Record<string, unknown>;
}

export interface RiskScoringConfig {
  /** Score thresholds for risk levels. */
  thresholds: {
    medium: number;
    high: number;
    critical: number;
  };
}

const DEFAULT_CONFIG: RiskScoringConfig = {
  thresholds: {
    medium: 30,
    high: 60,
    critical: 80,
  },
};

const STELLAR_SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/g;

export interface RiskScoringActor {
  readonly role: 'maintainer' | 'organizer' | 'reviewer' | 'attendee' | 'anonymous';
  readonly id?: string;
}

export interface SanitizedRiskAssessment {
  readonly level: RiskLevel;
  readonly explanation: string;
  readonly signalsCount: number;
  readonly assessedAt: string;
  readonly isSanitized: true;
}

/** Validates threshold monotonicity: 0 <= medium < high < critical <= 100. */
export function isValidRiskScoringConfig(config: RiskScoringConfig): boolean {
  if (!config || !config.thresholds) return false;
  const { medium, high, critical } = config.thresholds;
  return (
    Number.isFinite(medium) &&
    Number.isFinite(high) &&
    Number.isFinite(critical) &&
    medium >= 0 &&
    medium < high &&
    high < critical &&
    critical <= 100
  );
}

function sanitizeContextValue(value: unknown): string {
  return String(value).replace(STELLAR_SECRET_SEED_PATTERN, '[REDACTED]');
}

/**
 * Evaluate risk signals and produce an explainable assessment (#276, #572).
 *
 * Complexity:
 * - Time: O(N + F log F) where N = signals.length and F <= N is unique fired signals.
 * - Space: O(F) for the deduplication Map and sorted signal breakdown.
 */
export function assessRisk(
  signals: RiskSignalInput[],
  config: RiskScoringConfig = DEFAULT_CONFIG,
): RiskAssessment {
  const effectiveConfig = isValidRiskScoringConfig(config) ? config : DEFAULT_CONFIG;
  const deduped = new Map<string, RiskSignal>();

  for (const signal of signals) {
    if (!signal.fired) continue;

    // Clamp each contribution to [0, 100] so negative/NaN weights can never reduce risk
    const score =
      Number.isFinite(signal.maxScore) && signal.maxScore > 0
        ? Math.min(signal.maxScore, 100)
        : 0;

    // Build explanation from context, replacing all occurrences and scrubbing secret seeds
    let explanation = signal.explanation;
    if (signal.context) {
      for (const [key, value] of Object.entries(signal.context)) {
        explanation = explanation.replaceAll(`{${key}}`, sanitizeContextValue(value));
      }
    }
    explanation = explanation.replace(STELLAR_SECRET_SEED_PATTERN, '[REDACTED]');

    const existing = deduped.get(signal.id);
    if (!existing || score > existing.score) {
      deduped.set(signal.id, {
        id: signal.id,
        name: signal.name,
        score,
        explanation,
      });
    }
  }

  const firedSignals = Array.from(deduped.values()).sort(
    (left, right) => right.score - left.score || left.id.localeCompare(right.id)
  );

  let totalScore = 0;
  for (const signal of firedSignals) {
    totalScore += signal.score;
  }

  const clampedScore = Math.min(totalScore, 100);
  const level = getRiskLevel(clampedScore, effectiveConfig);
  const explanation = buildExplanation(clampedScore, level, firedSignals);

  return {
    score: clampedScore,
    level,
    signals: firedSignals,
    explanation,
    assessedAt: new Date().toISOString(),
  };
}

/**
 * Role-scoped risk assessment (#572).
 * Privileged actors receive full signal breakdowns and scores; unprivileged or
 * malformed actors fail closed to a sanitized risk level summary.
 */
export function assessRiskAuthorized(
  signals: RiskSignalInput[],
  actor: RiskScoringActor,
  config: RiskScoringConfig = DEFAULT_CONFIG,
): RiskAssessment | SanitizedRiskAssessment {
  const assessment = assessRisk(signals, config);
  const hasValidIdentity = actor != null && (actor.id === undefined || actor.id.trim().length > 0);
  const isPrivileged =
    hasValidIdentity &&
    (actor.role === 'maintainer' || actor.role === 'organizer' || actor.role === 'reviewer');

  if (isPrivileged) {
    return assessment;
  }

  return {
    level: assessment.level,
    explanation: `Risk assessment completed with level '${assessment.level}'.`,
    signalsCount: assessment.signals.length,
    assessedAt: assessment.assessedAt,
    isSanitized: true,
  };
}

function getRiskLevel(score: number, config: RiskScoringConfig): RiskLevel {
  if (score >= config.thresholds.critical) return 'critical';
  if (score >= config.thresholds.high) return 'high';
  if (score >= config.thresholds.medium) return 'medium';
  return 'low';
}

function buildExplanation(score: number, level: RiskLevel, signals: RiskSignal[]): string {
  if (signals.length === 0) {
    return `Risk score ${score}/100 (${level}) — no risk signals fired.`;
  }

  const signalSummary = signals
    .map((s) => `${s.name} (+${s.score})`)
    .join(', ');

  return `Risk score ${score}/100 (${level}) based on: ${signalSummary}.`;
}

/**
 * Common risk signal definitions for ticketing operations.
 */
export const RISK_SIGNALS = {
  highValueTransfer: (threshold: number): Omit<RiskSignalInput, 'fired'> => ({
    id: 'high_value_transfer',
    name: 'High-value transfer',
    maxScore: 30,
    explanation: 'Transfer amount exceeds normal threshold of {threshold}',
    context: { threshold },
  }),
  rapidSuccession: (count: number, windowMs: number): Omit<RiskSignalInput, 'fired'> => ({
    id: 'rapid_succession',
    name: 'Rapid succession',
    maxScore: 25,
    explanation: '{count} actions within {windowMs}ms',
    context: { count, windowMs },
  }),
  newAccount: (ageDays: number): Omit<RiskSignalInput, 'fired'> => ({
    id: 'new_account',
    name: 'New account',
    maxScore: 15,
    explanation: 'Account age is only {ageDays} days',
    context: { ageDays },
  }),
  unusualLocation: (currentCountry: string, usualCountry: string): Omit<RiskSignalInput, 'fired'> => ({
    id: 'unusual_location',
    name: 'Unusual location',
    maxScore: 20,
    explanation: 'Action from {currentCountry}, usual location is {usualCountry}',
    context: { currentCountry, usualCountry },
  }),
  bulkOperation: (itemCount: number): Omit<RiskSignalInput, 'fired'> => ({
    id: 'bulk_operation',
    name: 'Bulk operation',
    maxScore: 20,
    explanation: 'Operation affects {itemCount} items',
    context: { itemCount },
  }),
} as const;
