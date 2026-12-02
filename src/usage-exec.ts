/**
 * Executes `agy usage --json` (falling back once to `agy -p /usage
 * --output-format json` on older `agy < 1.5.22` CLIs) through BB's portable
 * process spawner with a shared monotonic timeout budget, output-buffer
 * ceiling, and immediate dual-stream signed-out termination.
 */

import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { experimental_spawnPortableProcess } from "@get-bb/plugin-sdk/provider-bridge";
import {
  AGY_LEGACY_USAGE_ARGS,
  AGY_USAGE_ARGS,
  SYSTEM_BIN_DIRS,
  USAGE_KILL_SETTLE_TIMEOUT_MS,
  USAGE_MAX_BUFFER_BYTES,
  USAGE_TIMEOUT_MS,
  USER_RELATIVE_BIN_DIRS,
} from "./constants.ts";
import { stopPortableChild } from "./process-stop.ts";
import {
  type AgyRunResult,
  createSubprocessError,
  type SingleProbeOutcome,
  type SubprocessBudget,
  UsageProbeSession,
} from "./usage-exec-policy.ts";

const ZERO_MS = 0 as const;
const PATH_ENV_NAME = "PATH" as const;
const WIN32_PLATFORM = "win32" as const;
const PORTABLE_STDIO = ["ignore", "pipe", "pipe"] as const;

/** Optional overrides so smoke scenarios can exercise subprocess budgets fast. */
export interface ReadAgyUsageOptions {
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

/**
 * Appends standard user/Homebrew bin paths (`~/.local/bin`, `/opt/homebrew/bin`)
 * when missing so `agy` resolves reliably after restarting BB from macOS Dock
 * or Spotlight where inherited GUI `PATH` omits user shell additions.
 */
export function buildPortableCliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = env.HOME?.trim() || homedir();
  const existingEntries = (env[PATH_ENV_NAME] ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const seen = new Set(existingEntries);
  const merged = [...existingEntries];

  const fallbackDirs = [
    ...USER_RELATIVE_BIN_DIRS.map((rel) => path.join(home, rel)),
    ...(process.platform === WIN32_PLATFORM ? [] : SYSTEM_BIN_DIRS),
  ];
  for (const dir of fallbackDirs) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }

  return {
    ...env,
    [PATH_ENV_NAME]: merged.join(path.delimiter),
  };
}

/** Wires stdout/stderr stream events into `UsageProbeSession` and returns an idempotent detach hook. */
function attachStreamTrackers(
  child: ChildProcess,
  session: UsageProbeSession,
  onEarlyStop: () => void,
): () => void {
  const onStdout = (chunk: Buffer) => {
    if (session.recordChunk("stdout", chunk)) {
      onEarlyStop();
    }
  };
  const onStderr = (chunk: Buffer) => {
    if (session.recordChunk("stderr", chunk)) {
      onEarlyStop();
    }
  };

  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);

  return () => {
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
}

/**
 * Isolates one child process's timers, stream detachment, and portable teardown
 * behind a typed `SingleProbeOutcome` so `runAgyUsage` can execute a one-shot
 * legacy fallback without leaking subprocess handles or exception-driven flow.
 */
function runSingleAgyUsage(
  budget: SubprocessBudget,
  childEnv: NodeJS.ProcessEnv,
  args: readonly string[],
  attemptTimeoutMs: number,
): Promise<SingleProbeOutcome> {
  return new Promise((resolve) => {
    const session = new UsageProbeSession(budget);
    let settled = false;
    let clearStopTimers: (() => void) | undefined;
    let detachStreams: (() => void) | undefined;

    let child: ChildProcess;
    try {
      child = experimental_spawnPortableProcess({
        command: budget.command,
        args: [...args],
        env: childEnv,
        stdio: [...PORTABLE_STDIO],
      });
    } catch (error) {
      resolve(session.failSpawn(error));
      return;
    }

    const settle = (outcome: SingleProbeOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      clearStopTimers?.();
      detachStreams?.();
      resolve(outcome);
    };

    const stopChild = () => {
      detachStreams?.();
      clearStopTimers ??= stopPortableChild(
        child,
        USAGE_KILL_SETTLE_TIMEOUT_MS,
        () => {
          settle(session.finish(child.exitCode, child.signalCode));
        },
      );
    };

    const timeoutTimer = setTimeout(() => {
      if (!settled && session.markTimeout()) {
        stopChild();
      }
    }, attemptTimeoutMs);

    detachStreams = attachStreamTrackers(child, session, stopChild);
    child.once("error", (error: NodeJS.ErrnoException) => {
      settle(session.failSpawn(error));
    });
    child.once("close", (code, signal) => {
      settle(session.finish(code, signal));
    });
  });
}

/**
 * Runs `agy usage --json` via BB's portable process spawner so Windows `.cmd`
 * shims work, signed-out CLIs report `unauthenticated` without launching an
 * OAuth browser flow, and older `agy < 1.5.22` installations fall back once to
 * `agy -p /usage --output-format json` within the same monotonic timeout budget.
 */
export async function runAgyUsage(
  command: string,
  env: NodeJS.ProcessEnv,
  options?: ReadAgyUsageOptions,
): Promise<AgyRunResult> {
  const startedAt = performance.now();
  const totalTimeoutMs = options?.timeoutMs ?? USAGE_TIMEOUT_MS;
  const maxBufferBytes = options?.maxBufferBytes ?? USAGE_MAX_BUFFER_BYTES;
  const childEnv = buildPortableCliEnv(env);
  const budget: SubprocessBudget = {
    command,
    startedAt,
    timeoutMs: totalTimeoutMs,
    maxBufferBytes,
  };

  const primary = await runSingleAgyUsage(
    budget,
    childEnv,
    options?.args ?? AGY_USAGE_ARGS,
    totalTimeoutMs,
  );
  if (primary.kind === "ok") {
    return primary.result;
  }
  if (options?.args !== undefined || !primary.canFallbackToLegacy) {
    throw primary.error;
  }

  const elapsedMs = Math.max(ZERO_MS, performance.now() - startedAt);
  const remainingTimeoutMs = Math.min(
    totalTimeoutMs,
    Math.ceil(totalTimeoutMs - elapsedMs),
  );
  if (remainingTimeoutMs <= ZERO_MS) {
    throw createSubprocessError(budget, "timeout", null, null, primary.error);
  }

  const legacy = await runSingleAgyUsage(
    budget,
    childEnv,
    AGY_LEGACY_USAGE_ARGS,
    remainingTimeoutMs,
  );
  if (legacy.kind === "ok") {
    return legacy.result;
  }
  throw legacy.error;
}
