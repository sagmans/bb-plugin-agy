/**
 * Wraps BB's generic ACP provider bridge inside the isolated provider-bridge
 * worker process to strictly allow only first-party Gemini models (`gemini-*`):
 * strips non-Gemini models from `model/list` responses and hard-rejects
 * non-Gemini thread/turn requests before they reach `agy acp`.
 */

import { StringDecoder } from "node:string_decoder";
import {
  BRIDGE_JSON_RPC_ERRORS,
  experimental_defineProviderBridge,
  type ProviderBridgeContext,
  type ProviderBridgeEntry,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  BLOCKED_NON_GEMINI_MODEL_MESSAGE,
  DEFAULT_GEMINI_MODEL_ID,
  GEMINI_MODEL_ID_PREFIX,
  MAX_PENDING_MODEL_LIST_IDS,
  MODEL_LIST_RPC_METHOD,
  MODEL_OPTION_KEY,
} from "./constants.ts";

const JSON_RPC_VERSION = "2.0" as const;
const NEWLINE = "\n" as const;
const UTF8_ENCODING = "utf8" as const;

const MODEL_GUARDED_METHODS: ReadonlySet<string> = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
]);

type JsonRpcId = string | number;
type StdoutWriteFn = typeof process.stdout.write;

/** Minimal writable stdout contract injectable by smoke tests without touching `process.stdout`. */
export interface BridgeStdoutTarget {
  write: StdoutWriteFn;
}

/** Injectable I/O hooks for deterministic offline verification of bridge filtering. */
export interface GeminiBridgeDeps {
  readonly stdout?: BridgeStdoutTarget;
}

/** Narrowing helper for JSON object records. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrowing helper for JSON-RPC 2.0 request/response identifiers. */
function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    (typeof value === "string" && value !== "") ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** Strict allowlist matching only first-party `gemini-*` model identifiers. */
export function isAllowedGeminiModelId(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(GEMINI_MODEL_ID_PREFIX);
}

/** Returns true when a model field holds a non-empty non-Gemini model identifier. */
function isBlockedModelString(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !isAllowedGeminiModelId(value)
  );
}

/** Checks both `options.model` and any `options.sessionOptions` model override for blocked models. */
function hasBlockedModelSelection(options: Record<string, unknown>): boolean {
  if (isBlockedModelString(options[MODEL_OPTION_KEY])) {
    return true;
  }
  const sessionOptions = options.sessionOptions;
  if (!isRecord(sessionOptions)) {
    return false;
  }
  for (const [key, value] of Object.entries(sessionOptions)) {
    if (
      key.trim().toLowerCase() === MODEL_OPTION_KEY &&
      isBlockedModelString(value)
    ) {
      return true;
    }
  }
  return false;
}

/** Records a pending `model/list` request id while capping memory under malformed traffic. */
function trackPendingModelListId(
  pendingIds: Set<JsonRpcId>,
  id: JsonRpcId,
): void {
  if (pendingIds.size >= MAX_PENDING_MODEL_LIST_IDS) {
    const oldest = pendingIds.values().next().value;
    if (oldest !== undefined) {
      pendingIds.delete(oldest);
    }
  }
  pendingIds.add(id);
}

/** Strips a blocked `selectedModel` from inbound `model/list` params so `agy` never probes it. */
function sanitizeModelListLine(
  parsed: Record<string, unknown>,
  rawLine: string,
): string {
  if (!isRecord(parsed.params)) {
    return rawLine;
  }
  if (!isBlockedModelString(parsed.params.selectedModel)) {
    return rawLine;
  }
  const { selectedModel: _dropped, ...restParams } = parsed.params;
  return JSON.stringify({ ...parsed, params: restParams });
}

/** Keeps only catalog entries whose `id` and `model` both satisfy the Gemini allowlist. */
function filterGeminiModelEntries(
  entries: unknown[],
): Record<string, unknown>[] {
  const allowed: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (
      isRecord(entry) &&
      typeof entry.id === "string" &&
      typeof entry.model === "string" &&
      isAllowedGeminiModelId(entry.id) &&
      isAllowedGeminiModelId(entry.model)
    ) {
      allowed.push(entry);
    }
  }
  return allowed;
}

/** Guarantees a remaining Gemini model carries `isDefault: true` if a filtered entry held it. */
function ensureDefaultGeminiModel(
  models: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (models.length === 0 || models.some((model) => model.isDefault === true)) {
    return models;
  }
  const preferredIndex = models.findIndex(
    (model) =>
      typeof model.id === "string" &&
      model.id.trim().toLowerCase() === DEFAULT_GEMINI_MODEL_ID,
  );
  const targetIndex = preferredIndex >= 0 ? preferredIndex : 0;
  return models.map((model, index) =>
    index === targetIndex ? { ...model, isDefault: true } : model,
  );
}

/** Filters `models` and `selectedOnlyModels` on matching outbound `model/list` responses. */
function filterModelListResponseLine(
  line: string,
  pendingIds: Set<JsonRpcId>,
): string {
  if (pendingIds.size === 0) {
    return line;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (
    !isRecord(parsed) ||
    !isJsonRpcId(parsed.id) ||
    !pendingIds.has(parsed.id)
  ) {
    return line;
  }
  pendingIds.delete(parsed.id);
  if (!isRecord(parsed.result)) {
    return line;
  }
  const nextResult: Record<string, unknown> = { ...parsed.result };
  let changed = false;
  if (Array.isArray(parsed.result.models)) {
    nextResult.models = ensureDefaultGeminiModel(
      filterGeminiModelEntries(parsed.result.models),
    );
    changed = true;
  }
  if (Array.isArray(parsed.result.selectedOnlyModels)) {
    nextResult.selectedOnlyModels = filterGeminiModelEntries(
      parsed.result.selectedOnlyModels,
    );
    changed = true;
  }
  return changed ? JSON.stringify({ ...parsed, result: nextResult }) : line;
}

/** Extracts an optional completion callback from overloaded `stream.write` arguments. */
function extractWriteCallback(
  args: readonly unknown[],
): ((error?: Error | null) => void) | undefined {
  for (const arg of args) {
    if (typeof arg === "function") {
      return arg as (error?: Error | null) => void;
    }
  }
  return undefined;
}

/** Decodes a `stream.write` chunk safely across multi-byte UTF-8 boundaries. */
function decodeChunk(
  chunk: string | Uint8Array,
  decoder: StringDecoder,
): string {
  return typeof chunk === "string" ? chunk : decoder.write(chunk);
}

/** Wraps a bridge stdout stream to filter tracked `model/list` responses across chunked writes. */
function createStdoutModelListFilter(
  stdoutTarget: BridgeStdoutTarget,
  pendingIds: Set<JsonRpcId>,
) {
  let rawOriginalWrite: StdoutWriteFn | null = null;
  let boundOriginalWrite: StdoutWriteFn | null = null;
  let lineBuffer = "";
  const decoder = new StringDecoder(UTF8_ENCODING);

  const writeRawLine = (line: string): void => {
    const sink = boundOriginalWrite ?? stdoutTarget.write.bind(stdoutTarget);
    sink(`${line}${NEWLINE}`);
  };

  const install = (): void => {
    if (rawOriginalWrite !== null) {
      return;
    }
    const rawOriginal = stdoutTarget.write;
    const boundOriginal = rawOriginal.bind(stdoutTarget);
    rawOriginalWrite = rawOriginal;
    boundOriginalWrite = boundOriginal;
    stdoutTarget.write = ((
      chunk: string | Uint8Array,
      ...rest: unknown[]
    ): boolean => {
      if (pendingIds.size === 0 && lineBuffer === "") {
        return (boundOriginal as (...args: unknown[]) => boolean)(
          chunk,
          ...rest,
        );
      }
      lineBuffer += decodeChunk(chunk, decoder);
      const callback = extractWriteCallback(rest);
      const segments = lineBuffer.split(NEWLINE);
      lineBuffer = segments.pop() ?? "";
      let ok = true;
      for (const segment of segments) {
        const filtered = filterModelListResponseLine(segment, pendingIds);
        ok = boundOriginal(`${filtered}${NEWLINE}`) && ok;
      }
      if (callback !== undefined) {
        callback(null);
      }
      return ok;
    }) as StdoutWriteFn;
  };

  const restore = (): void => {
    const trailing = `${lineBuffer}${decoder.end()}`;
    lineBuffer = "";
    pendingIds.clear();
    if (rawOriginalWrite === null || boundOriginalWrite === null) {
      return;
    }
    const rawSink = rawOriginalWrite;
    const boundSink = boundOriginalWrite;
    rawOriginalWrite = null;
    boundOriginalWrite = null;
    stdoutTarget.write = rawSink;
    if (trailing !== "") {
      boundSink(trailing);
    }
  };

  return { install, restore, writeRawLine };
}

/** Rejects inbound non-Gemini thread/turn requests and tracks `model/list` request ids. */
function handleGuardedLine(
  line: string,
  innerBridge: ProviderBridgeEntry,
  pendingIds: Set<JsonRpcId>,
  writeRawLine: (rawLine: string) => void,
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
    if (isJsonRpcId(parsed.id)) {
      trackPendingModelListId(pendingIds, parsed.id);
    }
    innerBridge.handleLine(sanitizeModelListLine(parsed, line));
    return;
  }
  if (
    MODEL_GUARDED_METHODS.has(parsed.method) &&
    isRecord(parsed.params) &&
    isRecord(parsed.params.options) &&
    hasBlockedModelSelection(parsed.params.options)
  ) {
    if (isJsonRpcId(parsed.id)) {
      writeRawLine(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: parsed.id,
          error: {
            code: BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            message: BLOCKED_NON_GEMINI_MODEL_MESSAGE,
          },
        }),
      );
    }
    return;
  }
  innerBridge.handleLine(line);
}

/**
 * Wraps `experimental_acpProviderBridge` so third-party models (`claude-*`,
 * `gpt-*`, etc.) are invisible in `model/list` and fail closed on every
 * thread/turn RPC before reaching `agy acp`.
 */
export function createGeminiOnlyProviderBridge(
  innerBridge: ProviderBridgeEntry,
  deps: GeminiBridgeDeps = {},
): ProviderBridgeEntry {
  const stdoutTarget = deps.stdout ?? process.stdout;
  const pendingModelListIds = new Set<JsonRpcId>();
  const stdoutFilter = createStdoutModelListFilter(
    stdoutTarget,
    pendingModelListIds,
  );

  const wrapShutdown = (hook?: () => void) => (): void => {
    stdoutFilter.restore();
    hook?.();
  };

  return experimental_defineProviderBridge({
    start: (context: ProviderBridgeContext): void => {
      stdoutFilter.install();
      innerBridge.start?.(context);
    },
    handleLine: (line: string): void => {
      handleGuardedLine(
        line,
        innerBridge,
        pendingModelListIds,
        stdoutFilter.writeRawLine,
      );
    },
    onClose: wrapShutdown(innerBridge.onClose),
    onSigterm: wrapShutdown(innerBridge.onSigterm),
    onSigint: wrapShutdown(innerBridge.onSigint),
  });
}
