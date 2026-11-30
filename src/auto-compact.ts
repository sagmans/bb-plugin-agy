/**
 * Coordinates opt-in idle-only context compaction on Antigravity (`agy`)
 * threads between turns without restarting the ACP process and without ever
 * steering active turns or sending synthetic continuation prompts.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { AutoCompactSdkClient } from "./auto-compact-client.ts";
import { readIdleContext } from "./auto-compact-idle-read.ts";
import {
  type AutoCompactThreadCandidate,
  DECISION_COMPACT,
  evaluateAutoCompactDecision,
  isEligibleAutoCompactThread,
} from "./auto-compact-policy.ts";
import {
  syncStateWithActivity,
  ThreadAutoCompactStore,
} from "./auto-compact-state.ts";
import type { PluginSettingsHandle } from "./settings.ts";

/** Per-run invalidation flag flipped when a thread becomes active or forgotten mid-read. */
interface ActiveIdleCheck {
  stale: boolean;
}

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
 * Coordinates per-thread locking, per-run invalidation against active/delete
 * TOCTOU races, and idle-only `threads.compact` execution across `agy`
 * threads; exported for deterministic smoke verification.
 */
export class AutoCompactor {
  private readonly lifecycle: AbortController;
  private readonly inFlight = new Map<string, ActiveIdleCheck>();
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
    for (const active of this.inFlight.values()) {
      active.stale = true;
    }
    this.inFlight.clear();
    this.pendingIdle.clear();
    this.store.clear();
  }

  /** Marks any in-flight idle read stale and drops tracked state after archive/delete. */
  forgetThread(threadId: string): void {
    this.invalidateInFlight(threadId);
    this.store.delete(threadId);
  }

  /** Cancels deferred idle replays and invalidates in-flight idle reads when a new turn starts. */
  handleThreadActive(threadId: string): void {
    this.invalidateInFlight(threadId);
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
    await this.runIdleWithLock(thread.id);
  }

  /** Flags the active idle check stale and drops any queued idle replay for `threadId`. */
  private invalidateInFlight(threadId: string): void {
    const active = this.inFlight.get(threadId);
    if (active !== undefined) {
      active.stale = true;
    }
    this.pendingIdle.delete(threadId);
  }

  /** Serializes per-thread idle checks and replays any deferred idle event once unlocked. */
  private async runIdleWithLock(threadId: string): Promise<void> {
    const check: ActiveIdleCheck = { stale: false };
    this.inFlight.set(threadId, check);
    try {
      await this.evaluateIdleThread(threadId, check);
    } finally {
      this.inFlight.delete(threadId);
      if (!this.lifecycle.signal.aborted && this.pendingIdle.delete(threadId)) {
        void this.runIdleWithLock(threadId);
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
  private async evaluateIdleThread(
    threadId: string,
    check: ActiveIdleCheck,
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      const read = await readIdleContext(
        this.client,
        threadId,
        this.lifecycle.signal,
      );
      if (this.lifecycle.signal.aborted || check.stale) {
        return;
      }
      if (read.kind === "below-threshold") {
        this.store.clearAwaitingDrop(threadId);
        return;
      }
      if (
        read.kind !== "ready" ||
        !this.isLiveThreadEligible(threadId, read.liveThread)
      ) {
        return;
      }
      const state = this.store.ensure(threadId);
      syncStateWithActivity(state, read.activity);
      const decision = evaluateAutoCompactDecision({
        threshold: read.threshold,
        usedTokens: read.usage.usedTokens,
        activity: read.activity,
        awaitingDropOrNewTurn: state.awaitingDropOrNewTurn,
        lastAttemptedTurnSeq: state.lastAttemptedIdleTurnSeq,
      });
      if (decision.action !== DECISION_COMPACT) {
        return;
      }
      // Latch before dispatch so a slow timeout or queued idle replay cannot double-compact.
      this.store.markAttempted(threadId, state, decision.turnSeq);
      await this.client.sendIdleCompact(
        threadId,
        decision.turnSeq,
        read.usage,
        read.threshold,
      );
    } catch (error) {
      this.client.logCheckError(threadId, startedAt, error);
    }
  }
}

/**
 * Registers idle-only auto-compaction lifecycle listeners using the shared
 * plugin settings handle; never subscribes to active-turn event streams or
 * sends synthetic continuation turns.
 */
export function registerAutoCompaction(
  bb: BbPluginApi,
  settings: PluginSettingsHandle,
): void {
  const lifecycle = new AbortController();
  const store = new ThreadAutoCompactStore();
  const compactor = new AutoCompactor(
    new AutoCompactSdkClient(bb, settings, lifecycle.signal),
    lifecycle,
    store,
  );

  bb.events.on("thread.active", ({ thread }) => {
    compactor.handleThreadActive(thread.id);
  });
  bb.events.on("thread.idle", ({ thread }) =>
    compactor.handleThreadIdle(thread),
  );
  bb.events.on("thread.archived", ({ thread }) => {
    compactor.forgetThread(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    compactor.forgetThread(thread.id);
  });
  bb.onDispose(() => {
    compactor.dispose();
  });
}
