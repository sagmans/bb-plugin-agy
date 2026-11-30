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

const INITIAL_EPOCH = 0 as const;
const EPOCH_STEP = 1 as const;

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
 * Coordinates per-thread locking, monotonic lifecycle epochs against active/
 * delete TOCTOU races, and idle-only `threads.compact` execution across `agy`
 * threads; exported for deterministic smoke verification.
 */
export class AutoCompactor {
  private readonly lifecycle: AbortController;
  private readonly inFlight = new Set<string>();
  private readonly pendingIdle = new Set<string>();
  private readonly threadEpoch = new Map<string, number>();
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
    this.threadEpoch.clear();
    this.store.clear();
  }

  /** Advances the thread epoch so any in-flight idle read fails closed after archive/delete. */
  forgetThread(threadId: string): void {
    this.bumpEpoch(threadId);
    this.pendingIdle.delete(threadId);
    this.store.delete(threadId);
  }

  /** Cancels deferred idle replays and invalidates in-flight idle reads when a new turn starts. */
  handleThreadActive(threadId: string): void {
    this.bumpEpoch(threadId);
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
    await this.runIdleWithLock(thread.id);
  }

  /** Increments a thread's lifecycle epoch only while a check or stored state exists. */
  private bumpEpoch(threadId: string): void {
    if (this.inFlight.has(threadId) || this.threadEpoch.has(threadId)) {
      this.threadEpoch.set(
        threadId,
        (this.threadEpoch.get(threadId) ?? INITIAL_EPOCH) + EPOCH_STEP,
      );
    }
  }

  /** Verifies no active/archive/delete transition occurred since the idle check started. */
  private isEpochCurrent(threadId: string, expectedEpoch: number): boolean {
    return (
      !this.lifecycle.signal.aborted &&
      (this.threadEpoch.get(threadId) ?? INITIAL_EPOCH) === expectedEpoch
    );
  }

  /** Serializes per-thread idle checks and replays any deferred idle event once unlocked. */
  private async runIdleWithLock(threadId: string): Promise<void> {
    this.inFlight.add(threadId);
    try {
      await this.evaluateIdleThread(threadId);
    } finally {
      this.inFlight.delete(threadId);
      if (!this.lifecycle.signal.aborted && this.pendingIdle.delete(threadId)) {
        void this.runIdleWithLock(threadId);
      } else if (this.store.peek(threadId) === null) {
        this.threadEpoch.delete(threadId);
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
    const epoch = this.threadEpoch.get(threadId) ?? INITIAL_EPOCH;
    try {
      const read = await readIdleContext(
        this.client,
        threadId,
        this.lifecycle.signal,
      );
      if (!this.isEpochCurrent(threadId, epoch)) {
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
      if (
        decision.action !== DECISION_COMPACT ||
        !this.isEpochCurrent(threadId, epoch)
      ) {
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
