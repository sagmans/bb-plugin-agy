/**
 * Coordinates opt-in idle-only context compaction on Antigravity (`agy`)
 * threads between turns without restarting the ACP process and without ever
 * steering active turns or sending synthetic continuation prompts.
 */

import type { AutoCompactSdkClient } from "./auto-compact-client.ts";
import { readIdleContext } from "./auto-compact-idle-read.ts";
import {
  type AutoCompactThreadCandidate,
  DECISION_COMPACT,
  evaluateAutoCompactDecision,
  isEligibleAutoCompactThread,
} from "./auto-compact-policy.ts";
import {
  syncStateWithActivity,
  type ThreadAutoCompactState,
  ThreadAutoCompactStore,
} from "./auto-compact-state.ts";

/** Minimal transport contract consumed by `AutoCompactor` so smoke checks need no SDK stub. */
export type AutoCompactorClient = Pick<
  AutoCompactSdkClient,
  | "readActiveThreshold"
  | "readLiveThread"
  | "readContextUsage"
  | "readRecentActivity"
  | "sendIdleCompact"
  | "logCheckError"
>;

/**
 * Coordinates per-thread locking, live-state re-verification, and idle-only
 * `threads.compact` execution across `agy` threads; exported for deterministic
 * smoke verification.
 */
export class AutoCompactor {
  private readonly lifecycle: AbortController;
  private readonly inFlight = new Set<string>();
  private readonly pendingIdle = new Set<string>();
  private readonly store: ThreadAutoCompactStore;
  private readonly client: AutoCompactorClient;

  // Explicit field assignment keeps Node native type stripping compatible.
  constructor(
    client: AutoCompactorClient,
    lifecycle: AbortController,
    store: ThreadAutoCompactStore = new ThreadAutoCompactStore(),
  ) {
    this.client = client;
    this.lifecycle = lifecycle;
    this.store = store;
  }

  /** Aborts in-flight SDK calls and releases per-thread tracking on plugin unload. */
  dispose(): void {
    this.lifecycle.abort();
    this.inFlight.clear();
    this.pendingIdle.clear();
    this.store.clear();
  }

  /** Drops per-thread tracking once a thread is archived or deleted. */
  forgetThread(threadId: string): void {
    this.pendingIdle.delete(threadId);
    this.store.delete(threadId);
  }

  /** Drops queued idle replays as soon as the user starts a new active turn. */
  handleThreadActive(threadId: string): void {
    this.pendingIdle.delete(threadId);
  }

  /** Evaluates an idle transition for opt-in between-turn compaction only. */
  async handleThreadIdle(thread: AutoCompactThreadCandidate): Promise<void> {
    if (this.lifecycle.signal.aborted) {
      return;
    }
    if (!isEligibleAutoCompactThread(thread)) {
      this.pendingIdle.delete(thread.id);
      return;
    }
    if (this.inFlight.has(thread.id)) {
      this.pendingIdle.add(thread.id);
      return;
    }
    await this.withThreadLock(thread.id, () =>
      this.evaluateIdleThread(thread.id),
    );
  }

  /** Guards post-await state mutations against plugin disposal or thread eviction. */
  private isCurrentState(
    threadId: string,
    state: ThreadAutoCompactState,
  ): boolean {
    return (
      !this.lifecycle.signal.aborted && this.store.peek(threadId) === state
    );
  }

  /** Serializes per-thread checks and replays any deferred idle check against live state. */
  private async withThreadLock(
    threadId: string,
    task: () => Promise<void>,
  ): Promise<void> {
    this.inFlight.add(threadId);
    try {
      await task();
    } finally {
      this.inFlight.delete(threadId);
      if (!this.lifecycle.signal.aborted && this.pendingIdle.delete(threadId)) {
        void this.withThreadLock(threadId, () =>
          this.evaluateIdleThread(threadId),
        );
      }
    }
  }

  /** Confirms the live thread is still idle and forgets archived or deleted threads. */
  private isLiveThreadEligible(
    threadId: string,
    liveThread: AutoCompactThreadCandidate | null,
  ): boolean {
    if (
      liveThread === null ||
      liveThread.archivedAt !== null ||
      liveThread.deletedAt !== null
    ) {
      this.forgetThread(threadId);
      return false;
    }
    return isEligibleAutoCompactThread(liveThread);
  }

  /** Compacts an idle thread that finished a turn above the opt-in threshold. */
  private async evaluateIdleThread(threadId: string): Promise<void> {
    const startedAt = Date.now();
    try {
      const { threshold, usage, activity, liveThread } = await readIdleContext(
        this.client,
        threadId,
        this.lifecycle.signal,
      );
      if (
        this.lifecycle.signal.aborted ||
        threshold === null ||
        usage === null
      ) {
        return;
      }
      if (usage.usedTokens < threshold) {
        this.store.clearAwaitingDrop(threadId);
        return;
      }
      if (
        activity === null ||
        !this.isLiveThreadEligible(threadId, liveThread)
      ) {
        return;
      }
      const state = this.store.ensure(threadId);
      syncStateWithActivity(state, activity);
      const decision = evaluateAutoCompactDecision({
        enabled: true,
        threshold,
        usedTokens: usage.usedTokens,
        activity,
        awaitingDropOrNewTurn: state.awaitingDropOrNewTurn,
        lastAttemptedTurnSeq: state.lastAttemptedIdleTurnSeq,
      });
      if (decision.action !== DECISION_COMPACT) {
        return;
      }
      await this.client.sendIdleCompact(
        threadId,
        decision.turnSeq,
        usage,
        threshold,
      );
      if (this.isCurrentState(threadId, state)) {
        this.store.markAttempted(threadId, state, decision.turnSeq);
      }
    } catch (error) {
      this.client.logCheckError(threadId, startedAt, error);
    }
  }
}
