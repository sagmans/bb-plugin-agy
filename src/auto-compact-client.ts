/**
 * Encapsulates bounded BB SDK loopback reads, settings validation, live thread
 * re-verification, and idle-only `threads.compact` dispatch so the coordinator
 * stays focused on locking and never sends synthetic prompts.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  AUTO_COMPACT_BOUNDARY_EVENT_TYPES,
  AUTO_COMPACT_ITEM_EVENT_TYPES,
  AUTO_COMPACT_USAGE_EVENT_TYPES,
  analyzeRecentThreadEvents,
  mergeRecentThreadEvents,
  type RecentThreadActivity,
} from "./auto-compact-events.ts";
import {
  type AutoCompactThreadCandidate,
  autoCompactThresholdSchema,
  type ContextUsageSnapshot,
  contextUsageSchema,
} from "./auto-compact-policy.ts";
import {
  AUTO_COMPACT_BOUNDARY_EVENTS_LIMIT,
  AUTO_COMPACT_COMPACT_TIMEOUT_MS,
  AUTO_COMPACT_ITEM_EVENTS_LIMIT,
  AUTO_COMPACT_READ_TIMEOUT_MS,
  AUTO_COMPACT_USAGE_EVENTS_LIMIT,
  HTTP_NOT_FOUND,
  PROVIDER_ID,
} from "./constants.ts";
import type { PluginSettingsHandle } from "./settings.ts";

const SETTINGS_READ_OPERATION = "auto-compact.read-settings" as const;
const TRIGGER_IDLE_OPERATION = "auto-compact.trigger" as const;
const CHECK_OPERATION = "auto-compact.check" as const;
const INVALID_CONFIG_OPERATION = "auto-compact.invalid-config" as const;
const EVENT_ORDER_DESC = "desc" as const;

/** Domain error raised when plugin disposal cancels an in-flight RPC wait. */
class AutoCompactAbortedError extends Error {
  constructor(operation: string) {
    super(`${operation} aborted by plugin disposal`);
    this.name = "AutoCompactAbortedError";
  }
}

/** Domain error raised when an SDK call without native AbortSignal exceeds its bound. */
export class AutoCompactRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`${operation} exceeded ${timeoutMs}ms timeout`);
    this.name = "AutoCompactRequestTimeoutError";
  }
}

/**
 * Bounds SDK reads lacking a native AbortSignal using a lazy thunk so disposed
 * calls never start and late rejections never crash Node 22.
 */
async function awaitWithTimeout<T>(
  run: () => Promise<T>,
  lifecycleSignal: AbortSignal,
  operation: string,
  timeoutMs: number,
): Promise<T> {
  if (lifecycleSignal.aborted) {
    throw new AutoCompactAbortedError(operation);
  }
  const task = run();
  // Suppress unhandled rejection if timeout or disposal settles the race first.
  void task.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(new AutoCompactAbortedError(operation));
        };
        lifecycleSignal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          reject(new AutoCompactRequestTimeoutError(operation, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== undefined) {
      lifecycleSignal.removeEventListener("abort", onAbort);
    }
  }
}

/** Distinguishes deleted threads (404) from transient RPC or network errors. */
function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "status" in error &&
    error.status === HTTP_NOT_FOUND
  );
}

/**
 * Wraps BB SDK thread reads and idle-only `threads.compact` commands with
 * lifecycle cancellation, per-call deadlines, and single-boundary logging.
 */
export class AutoCompactSdkClient {
  private readonly bb: BbPluginApi;
  private readonly settings: PluginSettingsHandle;
  private readonly lifecycleSignal: AbortSignal;

  // Explicit fields rather than parameter properties keep Node native type
  // stripping compatible when scripts import server modules directly.
  constructor(
    bb: BbPluginApi,
    settings: PluginSettingsHandle,
    lifecycleSignal: AbortSignal,
  ) {
    this.bb = bb;
    this.settings = settings;
    this.lifecycleSignal = lifecycleSignal;
  }

  /** Combines plugin disposal with a hard per-request timeout. */
  private requestSignal(timeoutMs: number): AbortSignal {
    return AbortSignal.any([
      this.lifecycleSignal,
      AbortSignal.timeout(timeoutMs),
    ]);
  }

  /** Validates plugin settings at the boundary, failing closed unless strictly `true`. */
  async readActiveThreshold(threadId: string): Promise<number | null> {
    const config = await awaitWithTimeout(
      () => this.settings.get(),
      this.lifecycleSignal,
      SETTINGS_READ_OPERATION,
      AUTO_COMPACT_READ_TIMEOUT_MS,
    );
    if (this.lifecycleSignal.aborted || config.autoCompactEnabled !== true) {
      return null;
    }
    const parsed = autoCompactThresholdSchema.safeParse(
      config.autoCompactTokenThreshold,
    );
    if (!parsed.success) {
      this.bb.log.warn(
        `op=${INVALID_CONFIG_OPERATION} threadId=${threadId} ` +
          `threshold=${String(config.autoCompactTokenThreshold)}`,
      );
      return null;
    }
    return parsed.data;
  }

  /** Re-reads the live thread row so TOCTOU state changes and deletions fail closed. */
  async readLiveThread(
    threadId: string,
  ): Promise<AutoCompactThreadCandidate | null> {
    try {
      return await this.bb.sdk.threads.get({
        threadId,
        signal: this.requestSignal(AUTO_COMPACT_READ_TIMEOUT_MS),
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  /** Reads and validates the thread's latest persisted context window usage. */
  async readContextUsage(
    threadId: string,
  ): Promise<ContextUsageSnapshot | null> {
    const response = await this.bb.sdk.threads.context({
      threadId,
      signal: this.requestSignal(AUTO_COMPACT_READ_TIMEOUT_MS),
    });
    if (response.usage === null) {
      return null;
    }
    const parsed = contextUsageSchema.safeParse(response.usage);
    return parsed.success ? parsed.data : null;
  }

  /**
   * Queries disjoint boundary, item, and usage event windows in parallel so
   * long multi-tool turns keep `turn/started` and usage watermarks visible.
   */
  async readRecentActivity(threadId: string): Promise<RecentThreadActivity> {
    const signal = this.requestSignal(AUTO_COMPACT_READ_TIMEOUT_MS);
    const [boundaryEvents, itemEvents, usageEvents] = await Promise.all([
      this.bb.sdk.threads.events.list({
        threadId,
        order: EVENT_ORDER_DESC,
        limit: AUTO_COMPACT_BOUNDARY_EVENTS_LIMIT,
        types: AUTO_COMPACT_BOUNDARY_EVENT_TYPES,
        signal,
      }),
      this.bb.sdk.threads.events.list({
        threadId,
        order: EVENT_ORDER_DESC,
        limit: AUTO_COMPACT_ITEM_EVENTS_LIMIT,
        types: AUTO_COMPACT_ITEM_EVENT_TYPES,
        signal,
      }),
      this.bb.sdk.threads.events.list({
        threadId,
        order: EVENT_ORDER_DESC,
        limit: AUTO_COMPACT_USAGE_EVENTS_LIMIT,
        types: AUTO_COMPACT_USAGE_EVENT_TYPES,
        signal,
      }),
    ]);
    return analyzeRecentThreadEvents(
      mergeRecentThreadEvents(boundaryEvents, itemEvents, usageEvents),
    );
  }

  /** Triggers in-place compaction on an idle thread without sending synthetic prompts. */
  async sendIdleCompact(
    threadId: string,
    turnSeq: number,
    usage: ContextUsageSnapshot,
    threshold: number,
  ): Promise<void> {
    this.bb.log.info(
      `op=${TRIGGER_IDLE_OPERATION} threadId=${threadId} providerId=${PROVIDER_ID} ` +
        `turnSeq=${turnSeq} usedTokens=${usage.usedTokens} ` +
        `threshold=${threshold} modelContextWindow=${usage.modelContextWindow}`,
    );
    await this.bb.sdk.threads.compact({
      threadId,
      signal: this.requestSignal(AUTO_COMPACT_COMPACT_TIMEOUT_MS),
    });
  }

  /** Logs operational failures once at the handler boundary with diagnostic metadata. */
  logCheckError(threadId: string, startedAt: number, error: unknown): void {
    if (this.lifecycleSignal.aborted) {
      return;
    }
    const elapsedMs = Date.now() - startedAt;
    this.bb.log.warn(
      `op=${CHECK_OPERATION} threadId=${threadId} providerId=${PROVIDER_ID} ` +
        `elapsedMs=${elapsedMs} ` +
        `cause=${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
