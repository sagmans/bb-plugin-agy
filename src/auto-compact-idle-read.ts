/**
 * Bounds read-only idle reconciliation so a transient RPC failure does not
 * skip an opt-in idle compaction, while short-circuiting immediately when
 * auto-compaction is disabled or usage is below threshold.
 */

import { setTimeout as delay } from "node:timers/promises";
import type { AutoCompactorClient } from "./auto-compact.ts";
import { AutoCompactRequestTimeoutError } from "./auto-compact-client.ts";
import type { RecentThreadActivity } from "./auto-compact-events.ts";
import type {
  AutoCompactThreadCandidate,
  ContextUsageSnapshot,
} from "./auto-compact-policy.ts";

const FIRST_ATTEMPT = 1;
const MAX_ATTEMPTS = 3;
const INITIAL_BACKOFF_MS = 100;
const BACKOFF_FACTOR = 2;
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const TIMEOUT_NAME = "TimeoutError";

/** Discriminates idle-read outcomes so callers never re-check nullable fields. */
export type IdleReadResult =
  | { readonly kind: "skip" }
  | { readonly kind: "below-threshold" }
  | {
      readonly kind: "ready";
      readonly threshold: number;
      readonly usage: ContextUsageSnapshot;
      readonly activity: RecentThreadActivity;
      readonly liveThread: AutoCompactThreadCandidate | null;
    };

/** Restricts retries to explicit transient transport failures. */
function isTransientReadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof AutoCompactRequestTimeoutError ||
    error.name === TIMEOUT_NAME
  )
    return true;
  if ("status" in error && typeof error.status === "number")
    return RETRYABLE_STATUSES.has(error.status);
  const reason = error.cause instanceof Error ? error.cause : error;
  return (
    "code" in reason &&
    typeof reason.code === "string" &&
    RETRYABLE_CODES.has(reason.code)
  );
}

/** Keeps the original cause available while identifying the next read attempt in the operation log. */
class IdleReadRetry extends Error {
  constructor(attempt: number, cause: unknown) {
    super(
      `retrying idle reads after attempt ${attempt}: ${cause instanceof Error ? cause.name : "transport failure"}`,
      { cause },
    );
  }
}

/**
 * Reads settings, usage, event history, and live thread state for an idle
 * check, returning early with zero extra loopback RPCs when disabled.
 */
export async function readIdleContext(
  client: AutoCompactorClient,
  threadId: string,
  signal: AbortSignal,
): Promise<IdleReadResult> {
  const startedAt = Date.now();
  for (let attempt = FIRST_ATTEMPT; ; attempt++) {
    signal.throwIfAborted();
    try {
      const threshold = await client.readActiveThreshold(threadId);
      if (threshold === null) {
        return { kind: "skip" };
      }
      const usage = await client.readContextUsage(threadId);
      if (usage === null) {
        return { kind: "skip" };
      }
      if (usage.usedTokens < threshold) {
        return { kind: "below-threshold" };
      }
      const [activity, liveThread] = await Promise.all([
        client.readRecentActivity(threadId),
        client.readLiveThread(threadId),
      ]);
      return { kind: "ready", threshold, usage, activity, liveThread };
    } catch (error) {
      if (
        signal.aborted ||
        attempt >= MAX_ATTEMPTS ||
        !isTransientReadError(error)
      )
        throw error;
      client.logCheckError(
        threadId,
        startedAt,
        new IdleReadRetry(attempt, error),
      );
      const backoff =
        INITIAL_BACKOFF_MS * BACKOFF_FACTOR ** (attempt - FIRST_ATTEMPT);
      await delay(backoff + Math.random() * backoff, undefined, { signal });
    }
  }
}
