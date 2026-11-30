/**
 * Shared idle auto-compaction smoke fixtures so scenario files stay concise
 * and build events, candidates, and client stubs uniformly.
 */

import type { AutoCompactorClient } from "../src/auto-compact.ts";
import {
  analyzeRecentThreadEvents,
  type RecentThreadEvent,
} from "../src/auto-compact-events.ts";
import {
  type AutoCompactThreadCandidate,
  evaluateAutoCompactDecision,
  IDLE_THREAD_STATUS,
} from "../src/auto-compact-policy.ts";
import {
  AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
  PROVIDER_ID,
} from "../src/constants.ts";

export const THREAD_ID_PRIMARY = "thr_smoke_1" as const;
export const THREAD_ID_SECONDARY = "thr_smoke_2" as const;
export const THREAD_ID_EVICT = "thr_smoke_3" as const;
export const ACTIVE_THREAD_STATUS = "active" as const;
export const LRU_CAPACITY_TWO = 2 as const;
export const COMPLETED_STATUS = "completed" as const;
export const COMPACTION_ITEM_ID = "cmp_1" as const;
export const COMPACTION_ITEM_TYPE = "contextCompaction" as const;
export const COMPACTION_TURN_SKIP_REASON = "compaction-turn" as const;
export const NO_TURN_SKIP_REASON = "no-turn-started" as const;
export const ALREADY_COMPACTED_SKIP_REASON =
  "already-compacted-or-cleared" as const;
export const TURN_STARTED_EVENT = "turn/started" as const;
export const TURN_COMPLETED_EVENT = "turn/completed" as const;
export const ITEM_STARTED_EVENT = "item/started" as const;
export const USAGE_UPDATED_EVENT = "thread/contextWindowUsage/updated" as const;
export const INTERRUPTED_EVENT = "system/thread/interrupted" as const;
export const THREAD_COMPACTED_EVENT = "thread/compacted" as const;

export const ABOVE_THRESHOLD_TOKENS = 260_000 as const;
export const MODEL_CONTEXT_WINDOW = 1_000_000 as const;
export const ABOVE_THRESHOLD_USAGE = {
  usedTokens: ABOVE_THRESHOLD_TOKENS,
  modelContextWindow: MODEL_CONTEXT_WINDOW,
} as const;
export const SEQ_TURN_START = 10 as const;
export const SEQ_COMPACTION_ITEM = 11 as const;
export const SEQ_USAGE_UPDATE = 14 as const;
export const SEQ_TURN_COMPLETE = 16 as const;
export const SEQ_INTERRUPT = 17 as const;
export const SEQ_COMPACTED = 18 as const;
export const ZERO_COUNT = 0 as const;

/** Builds a realistic thread candidate so smoke cases override only id or status. */
export function makeThreadCandidate(
  id: string,
  status: string,
): AutoCompactThreadCandidate {
  return {
    id,
    providerId: PROVIDER_ID,
    status,
    archivedAt: null,
    deletedAt: null,
    queuedMessageCount: ZERO_COUNT,
    activeBackgroundAgentCount: ZERO_COUNT,
  };
}

/** Builds one shared recording `AutoCompactorClient` stub for offline idle cases. */
export function createSmokeCompactorClient(
  actions: string[],
  overrides: Partial<AutoCompactorClient>,
): AutoCompactorClient {
  const push = (label: string): void => {
    actions.push(label);
  };
  return {
    readActiveThreshold: async () => AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
    readLiveThread: async () =>
      makeThreadCandidate(THREAD_ID_PRIMARY, IDLE_THREAD_STATUS),
    readContextUsage: async () => ABOVE_THRESHOLD_USAGE,
    readRecentActivity: async () => analyzeRecentThreadEvents([]),
    sendIdleCompact: async () => push("idle-compact"),
    logCheckError: () => push("error"),
    ...overrides,
  };
}

/** Builds shared above-threshold idle policy inputs so smoke cases vary only activity. */
export function evaluateSmokePolicy(
  activity: ReturnType<typeof analyzeRecentThreadEvents>,
) {
  return evaluateAutoCompactDecision({
    enabled: true,
    threshold: AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
    usedTokens: ABOVE_THRESHOLD_TOKENS,
    activity,
    awaitingDropOrNewTurn: false,
    lastAttemptedTurnSeq: null,
  });
}

/** Builds a completed turn event window with optional extra events between start and finish. */
export function completedTurnActivity(
  ...middleEvents: RecentThreadEvent[]
): ReturnType<typeof analyzeRecentThreadEvents> {
  return analyzeRecentThreadEvents([
    {
      seq: SEQ_TURN_COMPLETE,
      type: TURN_COMPLETED_EVENT,
      data: { status: COMPLETED_STATUS },
    },
    ...middleEvents,
    { seq: SEQ_TURN_START, type: TURN_STARTED_EVENT },
  ]);
}
