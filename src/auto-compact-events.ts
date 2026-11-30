/**
 * Parses and merges non-delta thread event windows into deterministic turn and
 * compaction boundary summaries so opt-in idle compaction decisions stay pure
 * and never re-compact after manual `/compact`, context clears, or user stops.
 */

import { z } from "zod";
import { AUTO_COMPACT_TEXT_BLOCK_TYPE } from "./constants.ts";

const ZERO_COUNT = 0 as const;
const FIRST_EVENT_INDEX = 0 as const;
const SINGLE_BLOCK_COUNT = 1 as const;
const EMPTY_TURN_STATUS = "" as const;
const COMMAND_RESOURCE_KIND = "command" as const;
const USER_INITIATOR = "user" as const;
const COMPACT_COMMAND_NAME = "compact" as const;
const COMPACT_COMMAND_TEXT = "/compact" as const;
const COMPACTION_SKIPPED_WARNING = "compaction-skipped" as const;
const COMPACTION_ITEM_TYPE = "contextCompaction" as const;

const TURN_STARTED_EVENT = "turn/started" as const;
const TURN_COMPLETED_EVENT = "turn/completed" as const;
const ITEM_STARTED_EVENT = "item/started" as const;
const ITEM_COMPLETED_EVENT = "item/completed" as const;
const THREAD_COMPACTED_EVENT = "thread/compacted" as const;
const THREAD_CONTEXT_CLEARED_EVENT = "thread/context/cleared" as const;
const CONTEXT_USAGE_UPDATED_EVENT =
  "thread/contextWindowUsage/updated" as const;
const CLIENT_TURN_REQUESTED_EVENT = "client/turn/requested" as const;
const THREAD_INTERRUPTED_EVENT = "system/thread/interrupted" as const;
const PROVIDER_WARNING_EVENT = "provider/warning" as const;

const REQUEST_KIND_COMPACT = "compact" as const;
const REQUEST_KIND_USER = "user" as const;

type ClientRequestKind =
  | typeof REQUEST_KIND_COMPACT
  | typeof REQUEST_KIND_USER
  | null;

/**
 * Turn and compaction lifecycle events queried independently from high-volume
 * item events so `turn/started` never ages out on long multi-tool turns.
 */
export const AUTO_COMPACT_BOUNDARY_EVENT_TYPES = [
  TURN_STARTED_EVENT,
  TURN_COMPLETED_EVENT,
  THREAD_COMPACTED_EVENT,
  THREAD_CONTEXT_CLEARED_EVENT,
  CLIENT_TURN_REQUESTED_EVENT,
  THREAD_INTERRUPTED_EVENT,
  PROVIDER_WARNING_EVENT,
] as const;

/**
 * Item lifecycle events queried strictly disjoint from boundary and usage
 * queries so compaction turns remain recognizable without unbounded history scans.
 */
export const AUTO_COMPACT_ITEM_EVENT_TYPES = [
  ITEM_STARTED_EVENT,
  ITEM_COMPLETED_EVENT,
] as const;

/**
 * Context usage events queried in a dedicated single-row lookup so high tool
 * volume can never evict the latest usage watermark.
 */
export const AUTO_COMPACT_USAGE_EVENT_TYPES = [
  CONTEXT_USAGE_UPDATED_EVENT,
] as const;

const itemEventDataSchema = z.object({
  item: z.object({
    id: z.string(),
    type: z.string(),
  }),
});

const turnCompletedDataSchema = z.object({
  status: z.string(),
});

const warningDataSchema = z.object({
  category: z.string(),
});

const clientRequestBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  mentions: z
    .array(
      z.object({
        resource: z.object({
          kind: z.string(),
          name: z.string().optional(),
        }),
      }),
    )
    .optional(),
});

const clientTurnRequestedDataSchema = z.object({
  // Accept any string so future SDK initiators never break `/compact` parsing
  // while still failing closed on any non-`"user"` initiator.
  initiator: z.string().optional(),
  input: z.array(clientRequestBlockSchema).optional(),
});

/** Decouples pure event-window inspection from full SDK database row types. */
export interface RecentThreadEvent {
  readonly seq: number;
  readonly type: string;
  readonly data?: unknown;
}

/** Captures sequence watermarks needed to prevent stale or duplicate idle triggers. */
export interface RecentThreadActivity {
  readonly latestSeq: number;
  readonly latestTurnStartedSeq: number | null;
  readonly latestTurnCompleted: {
    readonly seq: number;
    readonly status: string;
  } | null;
  readonly latestCompactionBoundarySeq: number;
  readonly latestUsageEventSeq: number;
  readonly latestUserRequestSeq: number;
  readonly latestInterruptedSeq: number;
  readonly isCompactionTurn: boolean;
}

/**
 * Combines disjoint boundary, item, and usage event windows into one
 * newest-first stream so downstream boundary analysis runs in a single pass.
 */
export function mergeRecentThreadEvents(
  ...eventWindows: ReadonlyArray<readonly RecentThreadEvent[]>
): RecentThreadEvent[] {
  const bySeq = new Map<number, RecentThreadEvent>();
  for (const window of eventWindows) {
    for (const event of window) {
      bySeq.set(event.seq, event);
    }
  }
  return Array.from(bySeq.values()).sort((left, right) => right.seq - left.seq);
}

/** Identifies standalone `/compact` commands so they never re-arm idle auto-compaction. */
function isCompactClientRequest(
  blocks: readonly z.infer<typeof clientRequestBlockSchema>[],
): boolean {
  if (blocks.length !== SINGLE_BLOCK_COUNT) {
    return false;
  }
  const [first] = blocks;
  if (first === undefined || first.type !== AUTO_COMPACT_TEXT_BLOCK_TYPE) {
    return false;
  }
  if (first.text?.trim() === COMPACT_COMMAND_TEXT) {
    return true;
  }
  return (first.mentions ?? []).some(
    (mention) =>
      mention.resource.kind === COMMAND_RESOURCE_KIND &&
      mention.resource.name === COMPACT_COMMAND_NAME,
  );
}

/** Separates real human prompts from `/compact` and non-user requests. */
function classifyClientRequest(data: unknown): ClientRequestKind {
  const parsed = clientTurnRequestedDataSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }
  const blocks = parsed.data.input ?? [];
  if (isCompactClientRequest(blocks)) {
    return REQUEST_KIND_COMPACT;
  }
  if (
    parsed.data.initiator !== undefined &&
    parsed.data.initiator !== USER_INITIATOR
  ) {
    return null;
  }
  return REQUEST_KIND_USER;
}

/**
 * Recognizes compaction, context-clear, and skipped-compaction events as
 * boundaries so unshrinkable or freshly cleared contexts cannot loop.
 */
function isCompactionBoundaryEvent(event: RecentThreadEvent): boolean {
  if (
    event.type === THREAD_COMPACTED_EVENT ||
    event.type === THREAD_CONTEXT_CLEARED_EVENT
  ) {
    return true;
  }
  if (event.type !== PROVIDER_WARNING_EVENT) {
    return false;
  }
  const parsed = warningDataSchema.safeParse(event.data);
  return parsed.success && parsed.data.category === COMPACTION_SKIPPED_WARNING;
}

interface ActivityAccumulator {
  latestTurnStartedSeq: number | null;
  latestTurnCompleted: { seq: number; status: string } | null;
  latestCompactionBoundarySeq: number;
  latestUsageEventSeq: number;
  latestUserRequestSeq: number;
  latestInterruptedSeq: number;
  latestCompactRequestSeq: number;
  insideLatestTurn: boolean;
  isCompactionTurn: boolean;
}

/** Records a turn-completion boundary and closes item scanning for prior turns. */
function recordTurnCompleted(
  event: RecentThreadEvent,
  acc: ActivityAccumulator,
): void {
  if (acc.latestTurnCompleted === null) {
    const parsed = turnCompletedDataSchema.safeParse(event.data);
    acc.latestTurnCompleted = {
      seq: event.seq,
      status: parsed.success ? parsed.data.status : EMPTY_TURN_STATUS,
    };
    return;
  }
  acc.insideLatestTurn = false;
}

/** Marks the newest completed turn as a compaction turn when it emitted a compaction item. */
function inspectTurnItemEvent(
  event: RecentThreadEvent,
  acc: ActivityAccumulator,
): void {
  const parsed = itemEventDataSchema.safeParse(event.data);
  if (parsed.success && parsed.data.item.type === COMPACTION_ITEM_TYPE) {
    acc.isCompactionTurn = true;
  }
}

/** Records human prompt and standalone `/compact` watermarks from client turn requests. */
function recordClientRequest(
  event: RecentThreadEvent,
  acc: ActivityAccumulator,
): void {
  const kind = classifyClientRequest(event.data);
  if (kind === REQUEST_KIND_USER) {
    acc.latestUserRequestSeq = Math.max(acc.latestUserRequestSeq, event.seq);
  } else if (kind === REQUEST_KIND_COMPACT) {
    acc.latestCompactRequestSeq = Math.max(
      acc.latestCompactRequestSeq,
      event.seq,
    );
  }
}

/** Reduces one newest-first event into the turn and compaction boundary accumulator. */
function recordRecentEvent(
  event: RecentThreadEvent,
  acc: ActivityAccumulator,
): void {
  if (isCompactionBoundaryEvent(event)) {
    acc.latestCompactionBoundarySeq = Math.max(
      acc.latestCompactionBoundarySeq,
      event.seq,
    );
  }
  switch (event.type) {
    case TURN_STARTED_EVENT:
      acc.latestTurnStartedSeq ??= event.seq;
      acc.insideLatestTurn = false;
      return;
    case TURN_COMPLETED_EVENT:
      recordTurnCompleted(event, acc);
      return;
    case ITEM_STARTED_EVENT:
    case ITEM_COMPLETED_EVENT:
      if (acc.insideLatestTurn) {
        inspectTurnItemEvent(event, acc);
      }
      return;
    case CONTEXT_USAGE_UPDATED_EVENT:
      acc.latestUsageEventSeq = Math.max(acc.latestUsageEventSeq, event.seq);
      return;
    case THREAD_INTERRUPTED_EVENT:
      acc.latestInterruptedSeq = Math.max(acc.latestInterruptedSeq, event.seq);
      return;
    case CLIENT_TURN_REQUESTED_EVENT:
      recordClientRequest(event, acc);
      return;
    default:
      return;
  }
}

/**
 * Reduces a descending (`order: "desc"`) non-delta event window into the
 * boundary facts required for safe idle-only compaction decisions.
 */
export function analyzeRecentThreadEvents(
  events: readonly RecentThreadEvent[],
): RecentThreadActivity {
  const acc: ActivityAccumulator = {
    latestTurnStartedSeq: null,
    latestTurnCompleted: null,
    latestCompactionBoundarySeq: ZERO_COUNT,
    latestUsageEventSeq: ZERO_COUNT,
    latestUserRequestSeq: ZERO_COUNT,
    latestInterruptedSeq: ZERO_COUNT,
    latestCompactRequestSeq: ZERO_COUNT,
    insideLatestTurn: true,
    isCompactionTurn: false,
  };
  for (const event of events) {
    recordRecentEvent(event, acc);
  }
  const latestCompactSettlementSeq = Math.max(
    acc.latestTurnCompleted?.seq ?? ZERO_COUNT,
    acc.latestCompactionBoundarySeq,
    acc.latestInterruptedSeq,
    acc.latestUserRequestSeq,
  );
  const pendingCompactRequest =
    acc.latestCompactRequestSeq > latestCompactSettlementSeq;

  return {
    latestSeq: events[FIRST_EVENT_INDEX]?.seq ?? ZERO_COUNT,
    latestTurnStartedSeq: acc.latestTurnStartedSeq,
    latestTurnCompleted: acc.latestTurnCompleted,
    latestCompactionBoundarySeq: acc.latestCompactionBoundarySeq,
    latestUsageEventSeq: acc.latestUsageEventSeq,
    latestUserRequestSeq: acc.latestUserRequestSeq,
    latestInterruptedSeq: acc.latestInterruptedSeq,
    isCompactionTurn: acc.isCompactionTurn || pendingCompactRequest,
  };
}
