/**
 * Wraps BB's generic ACP provider bridge inside the isolated provider-bridge
 * worker process to strictly allow only first-party Gemini models (`gemini-*`):
 * handles `model/list` directly with Gemini-only ACP discovery so non-Gemini
 * models never receive `session/set_config_option` probes, pins omitted/blank
 * thread/turn models to `gemini-4-neon`, and hard-rejects non-Gemini model
 * selections before they reach `agy acp`.
 */

import {
  BRIDGE_JSON_RPC_ERRORS,
  type BridgeSendError,
  createBridgeIo,
  experimental_BridgeRecoveryError,
  experimental_defineProviderBridge,
  isRecord,
  type ProviderBridgeContext,
  type ProviderBridgeEntry,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  BLOCKED_NON_GEMINI_MODEL_MESSAGE,
  DEFAULT_GEMINI_MODEL_ID,
  LOG_PREFIX,
  MODEL_LIST_RPC_METHOD,
  MODEL_OPTION_KEY,
} from "./constants.ts";
import { antigravityDialect } from "./dialect.ts";
import {
  ensureDefaultGeminiModel,
  filterGeminiModelEntries,
  isAllowedGeminiModelId,
  isJsonRpcId,
  type JsonRpcId,
  type ModelListResult,
  parseModelListRequest,
} from "./gemini-policy.ts";
import {
  createGeminiModelDiscovery,
  type GeminiModelDiscovery,
} from "./model-list.ts";

const INVALID_MODEL_LIST_PARAMS_MESSAGE =
  'Invalid params for "model/list".' as const;
const GENERIC_MODEL_LIST_FAILURE_MESSAGE =
  "Failed to discover Antigravity Gemini models." as const;

const MODEL_GUARDED_METHODS: ReadonlySet<string> = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
]);

type StdoutWriteFn = typeof process.stdout.write;

interface BridgeIoWriters {
  readonly sendResult: (id: JsonRpcId, result: unknown) => void;
  readonly sendError: BridgeSendError;
}

/** Minimal writable stdout contract injectable by smoke tests without touching `process.stdout`. */
export interface BridgeStdoutTarget {
  write: StdoutWriteFn;
}

/** Injectable I/O and discovery hooks for deterministic offline verification of bridge guards. */
export interface GeminiBridgeDeps {
  readonly stdout?: BridgeStdoutTarget;
  readonly discovery?: GeminiModelDiscovery;
}

/** Returns true when a model field holds a non-empty non-Gemini model identifier. */
function isBlockedModelString(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !isAllowedGeminiModelId(value)
  );
}

/** Checks `options.model` type/value and `options.sessionOptions` model keys for blocked values. */
function hasBlockedModelSelection(options: Record<string, unknown>): boolean {
  const modelValue = options[MODEL_OPTION_KEY];
  if (modelValue !== undefined && typeof modelValue !== "string") {
    return true;
  }
  if (isBlockedModelString(modelValue)) {
    return true;
  }
  const sessionOptions = options.sessionOptions;
  if (!isRecord(sessionOptions)) {
    return false;
  }
  for (const [key, value] of Object.entries(sessionOptions)) {
    if (
      key.trim().toLowerCase() === MODEL_OPTION_KEY &&
      (typeof value !== "string" || isBlockedModelString(value))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pins omitted or blank `options.model` to `DEFAULT_GEMINI_MODEL_ID` so
 * `selectAcpNativeModel` always switches `agy acp` explicitly to Gemini even
 * when starting from unknown CLI defaults or resuming older sessions.
 */
function ensureExplicitGeminiModelLine(
  parsed: Record<string, unknown>,
  params: Record<string, unknown>,
  options: Record<string, unknown>,
  rawLine: string,
): string {
  const modelValue = options[MODEL_OPTION_KEY];
  if (typeof modelValue === "string" && modelValue.trim() !== "") {
    return rawLine;
  }
  return JSON.stringify({
    ...parsed,
    params: {
      ...params,
      options: { ...options, [MODEL_OPTION_KEY]: DEFAULT_GEMINI_MODEL_ID },
    },
  });
}

/** Applies defense-in-depth Gemini filtering before emitting a `model/list` result frame. */
function sanitizeModelListResult(result: ModelListResult): ModelListResult {
  const selectedOnlyModels = filterGeminiModelEntries(
    result.selectedOnlyModels,
  ).map((model) => (model.isDefault ? { ...model, isDefault: false } : model));
  return {
    models: ensureDefaultGeminiModel(filterGeminiModelEntries(result.models)),
    selectedOnlyModels,
  };
}

/** Serializes a `model/list` failure onto JSON-RPC, preserving BB `BridgeRecoveryError` hints. */
function sendModelListError(
  id: JsonRpcId,
  error: unknown,
  sendError: BridgeSendError,
): void {
  if (error instanceof experimental_BridgeRecoveryError) {
    sendError(id, error.code, error.message, { recovery: error.recovery });
    return;
  }
  const message =
    error instanceof Error && error.message.trim() !== ""
      ? error.message
      : GENERIC_MODEL_LIST_FAILURE_MESSAGE;
  console.error(`${LOG_PREFIX} op=agy.model_list cause=${message}`);
  sendError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, message);
}

/** Handles `model/list` directly through Gemini-only discovery without forwarding to `innerBridge`. */
function handleModelListRequest(
  id: unknown,
  rawParams: unknown,
  discovery: GeminiModelDiscovery,
  isClosed: () => boolean,
  io: BridgeIoWriters,
): void {
  if (!isJsonRpcId(id)) {
    return;
  }
  const request = parseModelListRequest(rawParams);
  if (request === null) {
    io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      INVALID_MODEL_LIST_PARAMS_MESSAGE,
    );
    return;
  }
  void discovery.discover(request).then(
    (result) => {
      if (isClosed()) {
        return;
      }
      io.sendResult(id, sanitizeModelListResult(result));
    },
    (error: unknown) => {
      if (isClosed()) {
        return;
      }
      sendModelListError(id, error, io.sendError);
    },
  );
}

/** Enforces Gemini-only models on `model/list` and guarded thread/turn RPCs. */
function handleGuardedLine(
  line: string,
  innerBridge: ProviderBridgeEntry,
  discovery: GeminiModelDiscovery,
  isClosed: () => boolean,
  io: BridgeIoWriters,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    innerBridge.handleLine(line);
    return;
  }
  if (!isRecord(parsed) || typeof parsed.method !== "string") {
    innerBridge.handleLine(line);
    return;
  }
  if (parsed.method === MODEL_LIST_RPC_METHOD) {
    handleModelListRequest(parsed.id, parsed.params, discovery, isClosed, io);
    return;
  }
  if (MODEL_GUARDED_METHODS.has(parsed.method)) {
    if (
      !isRecord(parsed.params) ||
      !isRecord(parsed.params.options) ||
      hasBlockedModelSelection(parsed.params.options)
    ) {
      if (isJsonRpcId(parsed.id)) {
        io.sendError(
          parsed.id,
          BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
          BLOCKED_NON_GEMINI_MODEL_MESSAGE,
        );
      }
      return;
    }
    innerBridge.handleLine(
      ensureExplicitGeminiModelLine(
        parsed,
        parsed.params,
        parsed.params.options,
        line,
      ),
    );
    return;
  }
  innerBridge.handleLine(line);
}

/**
 * Wraps `experimental_acpProviderBridge` so `model/list` probes only Gemini
 * models directly over `agy acp`, omitted models pin explicitly to
 * `gemini-4-neon`, blocked selections fail closed before `agy acp`, and
 * shutdown drains active discovery children before `innerBridge` exits.
 */
export function createGeminiOnlyProviderBridge(
  innerBridge: ProviderBridgeEntry,
  deps: GeminiBridgeDeps = {},
): ProviderBridgeEntry {
  const stdoutTarget = deps.stdout ?? process.stdout;
  const io = createBridgeIo({
    write: (line) => {
      stdoutTarget.write(line);
    },
  });
  const discovery =
    deps.discovery ??
    createGeminiModelDiscovery({
      presentModel: antigravityDialect.presentModel,
    });
  let closed = false;
  let shutdownStarted = false;

  const wrapShutdown = (hook?: () => void) => (): void => {
    closed = true;
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    const hadActive = discovery.hasActive();
    const drain = discovery.dispose();
    if (!hadActive) {
      void drain;
      hook?.();
      return;
    }
    void drain
      .catch(() => {})
      .finally(() => {
        hook?.();
      });
  };

  return experimental_defineProviderBridge({
    start: (context: ProviderBridgeContext): void => {
      innerBridge.start?.(context);
    },
    handleLine: (line: string): void => {
      handleGuardedLine(line, innerBridge, discovery, () => closed, io);
    },
    onClose: wrapShutdown(innerBridge.onClose),
    onSigterm: wrapShutdown(innerBridge.onSigterm),
    onSigint: wrapShutdown(innerBridge.onSigint),
  });
}
