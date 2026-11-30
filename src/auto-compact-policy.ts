/**
 * Evaluates threshold, eligibility, and loop-prevention rules for opt-in idle
 * Antigravity (`agy`) auto-compaction without SDK or network dependencies so
 * between-turn invariants stay deterministically verifiable.
 */

import { z } from "zod";
import type { RecentThreadActivity } from "./auto-compact-events.ts";
import {
  AUTO_COMPACT_TOKEN_THRESHOLD_MAX,
  AUTO_COMPACT_TOKEN_THRESHOLD_MIN,
  PROVIDER_ID,
} from "./constants.ts";

const ZERO_COUNT = 0 as const;
const COMPLETED_TURN_STATUS = "completed" as const;
const DECISION_SKIP = "skip" as const;

export const IDLE_THREAD_STATUS = "idle" as const;
export const DECISION_COMPACT = "compact" as const;

const SKIP_DISABLED = "disabled" as const;
const SKIP_INVALID_THRESHOLD = "invalid-threshold" as const;
const SKIP_MISSING_USAGE = "missing-usage" as const;
const SKIP_BELOW_THRESHOLD = "below-threshold" as const;
const SKIP_STALE_USAGE = "stale-pre-compaction-usage" as const;
const SKIP_COMPACTION_TURN = "compaction-turn" as const;
const SKIP_NO_TURN = "no-turn-started" as const;
const SKIP_ALREADY_COMPACTED = "already-compacted-or-cleared" as const;
const SKIP_ALREADY_ATTEMPTED = "already-attempted" as const;
const SKIP_AWAITING_DROP = "awaiting-drop-or-new-turn" as const;

/** Typed skip reasons so diagnostic logs and policy callers never rely on arbitrary strings. */
export type AutoCompactSkipReason =
  | typeof SKIP_DISABLED
  | typeof SKIP_INVALID_THRESHOLD
  | typeof SKIP_MISSING_USAGE
  | typeof SKIP_BELOW_THRESHOLD
  | typeof SKIP_STALE_USAGE
  | typeof SKIP_COMPACTION_TURN
  | typeof SKIP_NO_TURN
  | typeof SKIP_ALREADY_COMPACTED
  | typeof SKIP_ALREADY_ATTEMPTED
  | typeof SKIP_AWAITING_DROP;

const THRESHOLD_INT_MESSAGE =
  "Auto-compact token threshold must be a whole number." as const;
const THRESHOLD_MIN_MESSAGE =
  `Auto-compact token threshold must be at least ${AUTO_COMPACT_TOKEN_THRESHOLD_MIN} tokens.` as const;
const THRESHOLD_MAX_MESSAGE =
  `Auto-compact token threshold must be at most ${AUTO_COMPACT_TOKEN_THRESHOLD_MAX} tokens.` as const;

/** Validates persisted and user-supplied thresholds at the plugin boundary. */
export const autoCompactThresholdSchema = z
  .number()
  .int(THRESHOLD_INT_MESSAGE)
  .min(AUTO_COMPACT_TOKEN_THRESHOLD_MIN, THRESHOLD_MIN_MESSAGE)
  .max(AUTO_COMPACT_TOKEN_THRESHOLD_MAX, THRESHOLD_MAX_MESSAGE);

/** Validates the server's reported context usage payload before comparing tokens. */
export const contextUsageSchema = z.object({
  usedTokens: z.number().finite().nonnegative(),
  modelContextWindow: z.number().finite().nonnegative(),
});

/** Minimal thread fields required to gate idle compaction without coupling to full DTOs. */
export interface AutoCompactThreadCandidate {
  readonly id: string;
  readonly providerId: string;
  readonly status: string;
  readonly archivedAt: number | null;
  readonly deletedAt: number | null;
  readonly queuedMessageCount: number;
  readonly activeBackgroundAgentCount: number;
}

/** Validated token counts returned by `threads.context`. */
export interface ContextUsageSnapshot {
  readonly usedTokens: number;
  readonly modelContextWindow: number;
}

/** Inputs required to evaluate opt-in idle compaction for one completed turn. */
export interface AutoCompactDecisionInput {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly usedTokens: number | null;
  readonly activity: RecentThreadActivity;
  readonly awaitingDropOrNewTurn: boolean;
  readonly lastAttemptedTurnSeq: number | null;
}

/** Discriminates actionable idle compactions from typed diagnostic skip reasons. */
export type AutoCompactDecision =
  | {
      readonly action: typeof DECISION_COMPACT;
      readonly turnSeq: number;
    }
  | {
      readonly action: typeof DECISION_SKIP;
      readonly reason: AutoCompactSkipReason;
    };

/** Restricts idle compaction checks to live, idle, unqueued `agy` threads. */
export function isEligibleAutoCompactThread(
  thread: AutoCompactThreadCandidate,
): boolean {
  return (
    thread.providerId === PROVIDER_ID &&
    thread.status === IDLE_THREAD_STATUS &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.queuedMessageCount === ZERO_COUNT &&
    thread.activeBackgroundAgentCount === ZERO_COUNT
  );
}

/** Rejects compaction turns, disabled settings, malformed thresholds, and sub-threshold usage. */
function evaluateUsageSkipReason(
  input: AutoCompactDecisionInput,
): AutoCompactSkipReason | null {
  if (input.activity.isCompactionTurn) {
    return SKIP_COMPACTION_TURN;
  }
  if (!input.enabled) {
    return SKIP_DISABLED;
  }
  if (!autoCompactThresholdSchema.safeParse(input.threshold).success) {
    return SKIP_INVALID_THRESHOLD;
  }
  if (
    input.usedTokens === null ||
    !Number.isFinite(input.usedTokens) ||
    input.usedTokens < ZERO_COUNT
  ) {
    return SKIP_MISSING_USAGE;
  }
  if (input.usedTokens < input.threshold) {
    return SKIP_BELOW_THRESHOLD;
  }
  return null;
}

/** Prevents compacting incomplete, interrupted, stale, or already-compacted turns. */
function evaluateBoundarySkipReason(
  input: AutoCompactDecisionInput,
  turnSeq: number,
): AutoCompactSkipReason | null {
  const { activity } = input;
  if (
    activity.latestTurnCompleted?.status !== COMPLETED_TURN_STATUS ||
    activity.latestTurnCompleted.seq <= turnSeq ||
    activity.latestInterruptedSeq >= turnSeq ||
    activity.latestUserRequestSeq > turnSeq
  ) {
    return SKIP_NO_TURN;
  }
  if (turnSeq <= activity.latestCompactionBoundarySeq) {
    return SKIP_ALREADY_COMPACTED;
  }
  if (
    activity.latestUsageEventSeq > ZERO_COUNT &&
    activity.latestUsageEventSeq <= activity.latestCompactionBoundarySeq
  ) {
    return SKIP_STALE_USAGE;
  }
  if (input.awaitingDropOrNewTurn) {
    return SKIP_AWAITING_DROP;
  }
  if (input.lastAttemptedTurnSeq === turnSeq) {
    return SKIP_ALREADY_ATTEMPTED;
  }
  return null;
}

/**
 * Decides whether an idle thread should compact in place between turns while
 * enforcing compaction-turn, interruption, and loop-prevention invariants.
 */
export function evaluateAutoCompactDecision(
  input: AutoCompactDecisionInput,
): AutoCompactDecision {
  const usageSkip = evaluateUsageSkipReason(input);
  if (usageSkip !== null) {
    return { action: DECISION_SKIP, reason: usageSkip };
  }
  const turnSeq = input.activity.latestTurnStartedSeq;
  if (turnSeq === null) {
    return { action: DECISION_SKIP, reason: SKIP_NO_TURN };
  }
  const boundarySkip = evaluateBoundarySkipReason(input, turnSeq);
  if (boundarySkip !== null) {
    return { action: DECISION_SKIP, reason: boundarySkip };
  }
  return { action: DECISION_COMPACT, turnSeq };
}
