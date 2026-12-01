/**
 * Runs a bounded JSON-RPC 2.0 stdio transport against a single short-lived
 * unmodified `agy acp` subprocess for Gemini-only catalog discovery, recording
 * child I/O via BB's bridge recorder, draining stderr without retaining OAuth
 * URLs, and destroying stdio streams on bounded process-tree teardown.
 */

import type { ChildProcess } from "node:child_process";
import {
  BRIDGE_JSON_RPC_ERRORS,
  createBridgeLineHandler,
  experimental_readBoundedLines,
  experimental_recordProviderChildIo,
  experimental_spawnPortableProcess,
  isRecord,
  withoutBridgeRuntimeEnv,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  AGY_NOT_INSTALLED_MESSAGE,
  MODEL_LIST_KILL_SETTLE_TIMEOUT_MS,
  MODEL_LIST_MAX_LINE_BYTES,
} from "./constants.ts";
import { isJsonRpcId, type JsonRpcId } from "./gemini-policy.ts";
import { stopPortableChild } from "./process-stop.ts";

const JSON_RPC_VERSION = "2.0" as const;
const NEWLINE = "\n" as const;
const ENOENT_CODE = "ENOENT" as const;
const AGENT_REQUEST_UNSUPPORTED_MESSAGE =
  "ACP model discovery does not support agent requests" as const;
const SPAWN_FAILURE_MESSAGE =
  "Failed to launch ACP discovery process." as const;
const RPC_FAILURE_MESSAGE = "ACP discovery request failed." as const;
const STOPPED_FAILURE_MESSAGE =
  "ACP discovery stopped before answering." as const;
const EXITED_FAILURE_MESSAGE =
  "ACP discovery process exited before answering." as const;
const WRITE_FAILURE_MESSAGE =
  "Failed to write ACP discovery request to stdin." as const;
const OVERFLOW_FAILURE_MESSAGE = `ACP discovery output exceeded ${MODEL_LIST_MAX_LINE_BYTES} bytes.`;
const DISCOVERY_STDIO = ["pipe", "pipe", "pipe"] as const;

/** Preserves structured JSON-RPC error codes and optional data returned by `agy acp`. */
export class AcpJsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

/** Minimal request/stop contract injectable by smoke tests without spawning `agy`. */
export interface AcpDiscoveryClient {
  readonly request: (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ) => Promise<unknown>;
  readonly stop: () => Promise<void>;
}

/** Process launch configuration passed when opening a short-lived ACP discovery session. */
export interface AcpDiscoverySpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly launchEnv: Readonly<Record<string, string>>;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface TransportState {
  readonly child: ChildProcess;
  readonly pending: Map<JsonRpcId, PendingRequest>;
  nextId: number;
  closed: boolean;
  fatalError: Error | null;
  stopPromise: Promise<void> | null;
  resolveStop: (() => void) | null;
  clearStopTimers: (() => void) | null;
}

/** Converts low-level spawn errors (`ENOENT`) into clear diagnostics without losing cause chains. */
function toSpawnError(error: unknown): Error {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  if (code === ENOENT_CODE) {
    return new Error(AGY_NOT_INSTALLED_MESSAGE, { cause: error });
  }
  return error instanceof Error
    ? error
    : new Error(SPAWN_FAILURE_MESSAGE, { cause: error });
}

/** Rejects every unsettled RPC request and clears its timeout handle. */
function failAllPending(state: TransportState, error: Error): void {
  for (const [id, entry] of state.pending.entries()) {
    state.pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }
}

/** Destroys child stdout/stderr handles so wedged descendants cannot keep readers or FDs alive. */
function destroyChildOutputStreams(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Completes any waiting `stop()` caller and clears SIGTERM/SIGKILL escalation timers. */
function settleStopped(state: TransportState): void {
  state.clearStopTimers?.();
  state.clearStopTimers = null;
  destroyChildOutputStreams(state.child);
  state.resolveStop?.();
  state.resolveStop = null;
}

/** Replies `-32601` to unexpected agent-initiated requests so discovery sessions never stall. */
function rejectAgentRequest(child: ChildProcess, id: JsonRpcId): void {
  if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
    return;
  }
  const frame = JSON.stringify({
    jsonrpc: JSON_RPC_VERSION,
    id,
    error: {
      code: BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      message: AGENT_REQUEST_UNSUPPORTED_MESSAGE,
    },
  });
  try {
    child.stdin.write(`${frame}${NEWLINE}`);
  } catch {
    // Ignore synchronous write failures when the child closes stdin mid-frame.
  }
}

/** Routes one parsed JSON-RPC stdout message to either its pending caller or agent-request rejection. */
function dispatchStdoutMessage(parsed: unknown, state: TransportState): void {
  if (!isRecord(parsed) || !isJsonRpcId(parsed.id)) {
    return;
  }
  if (typeof parsed.method === "string") {
    rejectAgentRequest(state.child, parsed.id);
    return;
  }
  const entry = state.pending.get(parsed.id);
  if (entry === undefined) {
    return;
  }
  state.pending.delete(parsed.id);
  clearTimeout(entry.timer);
  if (isRecord(parsed.error)) {
    const code =
      typeof parsed.error.code === "number"
        ? parsed.error.code
        : BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR;
    const message =
      typeof parsed.error.message === "string"
        ? parsed.error.message
        : RPC_FAILURE_MESSAGE;
    entry.reject(new AcpJsonRpcError(code, message, parsed.error.data));
    return;
  }
  entry.resolve(parsed.result);
}

/** Stops the discovery child idempotently with SIGTERM-to-SIGKILL escalation and stream teardown. */
function stopDiscoveryTransport(state: TransportState): Promise<void> {
  if (state.stopPromise !== null) {
    return state.stopPromise;
  }
  failAllPending(state, new Error(STOPPED_FAILURE_MESSAGE));
  destroyChildOutputStreams(state.child);
  if (state.closed) {
    state.stopPromise = Promise.resolve();
    return state.stopPromise;
  }
  state.stopPromise = new Promise<void>((resolve) => {
    state.resolveStop = resolve;
    try {
      state.child.stdin?.end();
    } catch {
      // Ignore broken stdin when the child is already exiting.
    }
    state.clearStopTimers = stopPortableChild(
      state.child,
      MODEL_LIST_KILL_SETTLE_TIMEOUT_MS,
      () => {
        state.closed = true;
        settleStopped(state);
      },
    );
  });
  return state.stopPromise;
}

/** Sends one JSON-RPC 2.0 request over child stdin with a hard per-call timeout and write cleanup. */
function sendDiscoveryRequest(
  state: TransportState,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  if (state.fatalError !== null) {
    return Promise.reject(state.fatalError);
  }
  const { stdin } = state.child;
  if (
    state.closed ||
    state.stopPromise !== null ||
    !stdin ||
    stdin.destroyed ||
    !stdin.writable
  ) {
    return Promise.reject(
      new Error(`ACP discovery connection closed before "${method}".`),
    );
  }
  state.nextId += 1;
  const id = state.nextId;
  let payload: string;
  try {
    payload = JSON.stringify({
      jsonrpc: JSON_RPC_VERSION,
      id,
      method,
      params,
    });
  } catch (error) {
    return Promise.reject(
      error instanceof Error
        ? error
        : new Error(WRITE_FAILURE_MESSAGE, { cause: error }),
    );
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!state.pending.delete(id)) {
        return;
      }
      reject(
        new Error(`ACP discovery "${method}" timed out after ${timeoutMs} ms.`),
      );
    }, timeoutMs);
    state.pending.set(id, { resolve, reject, timer });
    try {
      stdin.write(`${payload}${NEWLINE}`);
    } catch (error) {
      state.pending.delete(id);
      clearTimeout(timer);
      reject(
        error instanceof Error
          ? error
          : new Error(WRITE_FAILURE_MESSAGE, { cause: error }),
      );
    }
  });
}

/** Spawns a bounded unmodified `agy acp` process with sanitized env and guaranteed teardown. */
export function spawnAcpDiscoveryClient(
  spec: AcpDiscoverySpawnSpec,
): AcpDiscoveryClient {
  // Strip bridge runtime vars after merging launchEnv so overrides cannot re-inject them.
  const childEnv = withoutBridgeRuntimeEnv({ ...spec.env, ...spec.launchEnv });
  let child: ChildProcess;
  try {
    child = experimental_spawnPortableProcess({
      command: spec.command,
      args: [...spec.args],
      cwd: spec.cwd,
      env: childEnv,
      stdio: [...DISCOVERY_STDIO],
    });
  } catch (error) {
    throw toSpawnError(error);
  }
  experimental_recordProviderChildIo(child, { threadId: null });
  const state: TransportState = {
    child,
    pending: new Map(),
    nextId: 0,
    closed: false,
    fatalError: null,
    stopPromise: null,
    resolveStop: null,
    clearStopTimers: null,
  };
  // Drain stderr without buffering or logging so pipes cannot block and OAuth URLs never leak.
  child.stderr?.resume();
  child.stdin?.on("error", () => {});
  if (child.stdout !== null) {
    const handleLine = createBridgeLineHandler({
      handleParsedMessage: (parsed) => dispatchStdoutMessage(parsed, state),
    });
    experimental_readBoundedLines({
      input: child.stdout,
      maxLineBytes: MODEL_LIST_MAX_LINE_BYTES,
      onLine: handleLine,
      onOverflow: () => {
        state.fatalError = new Error(OVERFLOW_FAILURE_MESSAGE);
        failAllPending(state, state.fatalError);
        void stopDiscoveryTransport(state);
      },
    });
  }
  child.once("error", (error) => {
    state.fatalError = toSpawnError(error);
    state.closed = true;
    failAllPending(state, state.fatalError);
    settleStopped(state);
  });
  child.once("close", () => {
    state.closed = true;
    failAllPending(
      state,
      state.fatalError ?? new Error(EXITED_FAILURE_MESSAGE),
    );
    settleStopped(state);
  });
  return {
    request: (method, params, timeoutMs) =>
      sendDiscoveryRequest(state, method, params, timeoutMs),
    stop: () => stopDiscoveryTransport(state),
  };
}
