/**
 * Pure error types, dual-stream signed-out marker scanning, per-attempt probe
 * state encapsulation, and exit-outcome classification for `agy` quota probes
 * so subprocess I/O stays isolated from auth-detection and fallback rules while
 * raw child stderr never leaks into errors or logs.
 */

import { StringDecoder } from "node:string_decoder";
import { AGY_USAGE_AUTH_MARKERS } from "./constants.ts";

const SUCCESS_EXIT_CODE = 0 as const;
const CLI_USAGE_ERROR_EXIT_CODE = 2 as const;
const ZERO = 0 as const;
const UTF8_ENCODING = "utf8" as const;
const ENOENT_ERROR_CODE = "ENOENT" as const;
const USAGE_OPERATION = "agy.usage.exec" as const;
const AUTH_MARKER_OVERLAP =
  Math.max(...AGY_USAGE_AUTH_MARKERS.map((marker) => marker.length)) - 1;

/**
 * Matches top-level CLI parser rejections emitted by `agy < 1.5.22` when
 * invoked with `usage --json`, so only unsupported-subcommand failures trigger
 * the one-shot legacy `-p /usage` fallback.
 */
const UNSUPPORTED_USAGE_STDERR_PATTERNS: readonly RegExp[] = [
  /unexpected argument ["'`]?usage\b["'`]?/i,
  /flags? provided but not defined:\s*-{1,2}json\b/i,
  /unknown (?:sub)?command ["'`]?usage\b["'`]?/i,
  /unknown flag:\s*-{1,2}json\b/i,
];

/**
 * Distinguishes missing binaries, plugin-enforced timeouts, output overflows,
 * external signals, and non-zero exits without ambiguous boolean combinations
 * or raw stderr exposure.
 */
export type AgyUsageFailureKind =
  | "not-installed"
  | "timeout"
  | "max-buffer"
  | "signal"
  | "exit";

/** Subprocess facts kept for a one-pass diagnosis of a failed usage read. */
export interface AgyUsageErrorDetails {
  readonly operation: string;
  readonly command: string;
  readonly failureKind: AgyUsageFailureKind;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly elapsedMs: number;
}

/** Collected UTF-8 output streams from a completed or early-stopped probe. */
export interface AgyRunResult {
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Immutable overall deadline (monotonic `performance.now()` origin) and stdio
 * memory cap shared across the primary probe and any one-shot legacy fallback.
 */
export interface SubprocessBudget {
  readonly command: string;
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly maxBufferBytes: number;
}

/**
 * Typed single-attempt result separating internal legacy-fallback eligibility
 * from public `AgyUsageFailureKind` so `runAgyUsage` avoids exception-driven
 * control flow and never exposes phantom failure kinds.
 */
export type SingleProbeOutcome =
  | { readonly kind: "ok"; readonly result: AgyRunResult }
  | {
      readonly kind: "failed";
      readonly error: AgyUsageError;
      readonly canFallbackToLegacy: boolean;
    };

interface StreamAuthScanner {
  readonly decoder: StringDecoder;
  tail: string;
}

type StreamName = "stdout" | "stderr";
type StopReason = "auth" | "timeout" | "max-buffer";

interface StreamCapture {
  readonly chunks: Buffer[];
  readonly scanner: StreamAuthScanner;
}

/**
 * Preserves structured subprocess diagnostics and root `cause` when the CLI
 * fails or times out so host daemon logs enable single-pass investigation.
 */
export class AgyUsageError extends Error {
  readonly details: AgyUsageErrorDetails;

  constructor(
    message: string,
    details: AgyUsageErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AgyUsageError";
    this.details = details;
  }
}

/** Shared signed-out marker matcher used across streaming, exit, and payload parsing. */
export function hasUsageAuthMarker(text: string): boolean {
  return AGY_USAGE_AUTH_MARKERS.some((marker) => text.includes(marker));
}

/** Isolates UTF-8 decoding and marker overlap per stream so stdout/stderr chunks never interleave. */
function createStreamAuthScanner(): StreamAuthScanner {
  return { decoder: new StringDecoder(UTF8_ENCODING), tail: "" };
}

/** Scans a single decoded chunk plus overlap window for signed-out markers in O(N) time. */
function scanChunkForAuthMarker(
  scanner: StreamAuthScanner,
  chunk: Buffer,
): boolean {
  const windowText = scanner.tail + scanner.decoder.write(chunk);
  if (hasUsageAuthMarker(windowText)) {
    return true;
  }
  scanner.tail =
    AUTH_MARKER_OVERLAP > ZERO ? windowText.slice(-AUTH_MARKER_OVERLAP) : "";
  return false;
}

/**
 * Confirms an exit-2 failure came from an older CLI rejecting `usage --json`
 * (with no stdout payload) rather than a runtime error or signal.
 */
function isUnsupportedUsageSubcommand(
  code: number | null,
  signal: NodeJS.Signals | null,
  output: AgyRunResult,
): boolean {
  return (
    code === CLI_USAGE_ERROR_EXIT_CODE &&
    signal === null &&
    output.stdout.trim() === "" &&
    UNSUPPORTED_USAGE_STDERR_PATTERNS.some((pattern) =>
      pattern.test(output.stderr),
    )
  );
}

/** Avoids embedding raw child stderr in Error messages so OAuth URLs never leak. */
function failureLogMessage(
  failureKind: AgyUsageFailureKind,
  budget: SubprocessBudget,
): string {
  switch (failureKind) {
    case "not-installed":
      return "agy executable was not found";
    case "timeout":
      return `agy usage timed out after ${budget.timeoutMs} ms`;
    case "max-buffer":
      return `agy usage output exceeded ${budget.maxBufferBytes} bytes`;
    case "signal":
      return "agy usage was terminated by a signal";
    case "exit":
      return "agy usage exited with an error";
  }
}

/** Captures monotonic elapsed duration and root cause at failure time for one-pass diagnosis. */
export function createSubprocessError(
  budget: SubprocessBudget,
  failureKind: AgyUsageFailureKind,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  cause?: unknown,
): AgyUsageError {
  return new AgyUsageError(
    failureLogMessage(failureKind, budget),
    {
      operation: USAGE_OPERATION,
      command: budget.command,
      failureKind,
      exitCode,
      signal,
      elapsedMs: Math.max(
        ZERO,
        Math.round(performance.now() - budget.startedAt),
      ),
    },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Encapsulates per-spawn stdio buffering, byte-ceiling enforcement, isolated
 * per-stream auth scanning, timeout-priority guarding, and exit classification
 * so subprocess orchestration holds no split-brain mutable state.
 */
export class UsageProbeSession {
  private readonly budget: SubprocessBudget;
  private stopReason: StopReason | null = null;
  private totalBytes: number = ZERO;
  private readonly streams: Readonly<Record<StreamName, StreamCapture>> = {
    stdout: { chunks: [], scanner: createStreamAuthScanner() },
    stderr: { chunks: [], scanner: createStreamAuthScanner() },
  };

  // Explicit field assignment keeps Node native type stripping compatible.
  constructor(budget: SubprocessBudget) {
    this.budget = budget;
  }

  /**
   * Buffers one stream chunk within `maxBufferBytes` and checks its isolated
   * UTF-8 window for signed-out markers; returns true when the child must stop.
   */
  recordChunk(stream: StreamName, chunk: Buffer): boolean {
    if (this.stopReason !== null) {
      return false;
    }
    this.totalBytes += chunk.byteLength;
    if (this.totalBytes > this.budget.maxBufferBytes) {
      this.stopReason = "max-buffer";
      return true;
    }
    const capture = this.streams[stream];
    capture.chunks.push(chunk);
    if (scanChunkForAuthMarker(capture.scanner, chunk)) {
      this.stopReason = "auth";
      return true;
    }
    return false;
  }

  /**
   * Claims the timeout state only when no higher-priority auth prompt or buffer
   * breach has already triggered, keeping outcome classification race-free.
   */
  markTimeout(): boolean {
    if (this.stopReason !== null) {
      return false;
    }
    this.stopReason = "timeout";
    return true;
  }

  /** Classifies spawn errors at the boundary (`ENOENT` vs generic exit) without fallback. */
  failSpawn(error: unknown): SingleProbeOutcome {
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    const kind: AgyUsageFailureKind =
      code === ENOENT_ERROR_CODE ? "not-installed" : "exit";
    return {
      kind: "failed",
      error: createSubprocessError(this.budget, kind, null, null, error),
      canFallbackToLegacy: false,
    };
  }

  /**
   * Prioritizes verified auth prompts (stdout or stderr) and plugin-enforced
   * budgets over process signals so intentional stops never look like crashes.
   */
  finish(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): SingleProbeOutcome {
    const output: AgyRunResult = {
      stdout: Buffer.concat(this.streams.stdout.chunks).toString(UTF8_ENCODING),
      stderr: Buffer.concat(this.streams.stderr.chunks).toString(UTF8_ENCODING),
    };
    if (
      this.stopReason === "auth" ||
      hasUsageAuthMarker(output.stdout) ||
      hasUsageAuthMarker(output.stderr)
    ) {
      return { kind: "ok", result: output };
    }
    if (this.stopReason !== null) {
      return {
        kind: "failed",
        error: createSubprocessError(
          this.budget,
          this.stopReason,
          code,
          signal,
        ),
        canFallbackToLegacy: false,
      };
    }
    if (code === SUCCESS_EXIT_CODE && signal === null) {
      return { kind: "ok", result: output };
    }
    const kind: AgyUsageFailureKind = signal !== null ? "signal" : "exit";
    return {
      kind: "failed",
      error: createSubprocessError(this.budget, kind, code, signal),
      canFallbackToLegacy: isUnsupportedUsageSubcommand(code, signal, output),
    };
  }
}
