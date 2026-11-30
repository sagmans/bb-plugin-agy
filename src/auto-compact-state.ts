/**
 * Manages bounded LRU per-thread idle auto-compaction tracking so long-lived
 * BB servers cap memory and unshrinkable threads never re-compact in a loop.
 */

import type { RecentThreadActivity } from "./auto-compact-events.ts";
import { AUTO_COMPACT_MAX_TRACKED_THREADS } from "./constants.ts";

const ZERO_COUNT = 0 as const;

/** Mutable per-thread idle compaction watermarks reconciled against event history. */
export interface ThreadAutoCompactState {
  awaitingDropOrNewTurn: boolean;
  lastUserRequestSeq: number;
  lastAttemptedIdleTurnSeq: number | null;
}

/** Initializes clean per-thread defaults without leaking partial state. */
function createInitialThreadState(): ThreadAutoCompactState {
  return {
    awaitingDropOrNewTurn: false,
    lastUserRequestSeq: ZERO_COUNT,
    lastAttemptedIdleTurnSeq: null,
  };
}

/**
 * Reconciles tracked user-prompt watermarks against persisted events so new
 * human prompts re-arm opt-in idle compaction cleanly.
 */
export function syncStateWithActivity(
  state: ThreadAutoCompactState,
  activity: RecentThreadActivity,
): void {
  if (activity.latestUserRequestSeq > state.lastUserRequestSeq) {
    state.lastUserRequestSeq = activity.latestUserRequestSeq;
    state.awaitingDropOrNewTurn = false;
  }
}

/**
 * Bounds tracked threads with LRU eviction so idle compaction watermarks never
 * grow unbounded on long-running BB servers.
 */
export class ThreadAutoCompactStore {
  private readonly maxTrackedThreads: number;
  private readonly states = new Map<string, ThreadAutoCompactState>();

  // Explicit field assignment keeps Node native type stripping compatible.
  constructor(maxTrackedThreads: number = AUTO_COMPACT_MAX_TRACKED_THREADS) {
    this.maxTrackedThreads = maxTrackedThreads;
  }

  /** Inspects existing state without allocating or changing LRU order. */
  peek(threadId: string): ThreadAutoCompactState | null {
    return this.states.get(threadId) ?? null;
  }

  /** Latches the completed idle turn sequence so duplicate idle events do not re-compact. */
  markAttempted(
    threadId: string,
    state: ThreadAutoCompactState,
    turnSeq: number,
  ): void {
    if (this.peek(threadId) === state) {
      state.lastAttemptedIdleTurnSeq = Math.max(
        state.lastAttemptedIdleTurnSeq ?? ZERO_COUNT,
        turnSeq,
      );
      state.awaitingDropOrNewTurn = true;
    }
  }

  /** Re-arms compaction once observed usage drops below the configured threshold. */
  clearAwaitingDrop(threadId: string): void {
    const state = this.peek(threadId);
    if (state !== null) {
      state.awaitingDropOrNewTurn = false;
    }
  }

  /** Promotes or allocates bounded LRU state for one thread. */
  ensure(threadId: string): ThreadAutoCompactState {
    const existing = this.states.get(threadId);
    if (existing !== undefined) {
      this.states.delete(threadId);
      this.states.set(threadId, existing);
      return existing;
    }
    if (this.states.size >= this.maxTrackedThreads) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) {
        this.states.delete(oldest);
      }
    }
    const created = createInitialThreadState();
    this.states.set(threadId, created);
    return created;
  }

  /** Drops state when a thread is archived or deleted. */
  delete(threadId: string): void {
    this.states.delete(threadId);
  }

  /** Releases all tracked entries on plugin disposal. */
  clear(): void {
    this.states.clear();
  }
}
