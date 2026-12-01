/**
 * Wraps BB's generic ACP provider bridge inside the isolated provider-bridge
 * worker process to strictly allow only first-party Gemini models (`gemini-*`):
 * strips non-Gemini models from `model/list` responses, pins omitted/blank
 * thread/turn models to `gemini-4-neon`, and hard-rejects non-Gemini model
 * selections before they reach `agy acp`.
 */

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
const NEWLINE_BYTE = 0x0a as const;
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
type WriteCallback = (error?: Error | null) => void;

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

/**
 * Replaces a blocked `selectedModel` in `model/list` with `gemini-4-neon`
 * instead of deleting it so the SDK probes only Gemini rather than expanding
 * to a full-catalog probe across blocked third-party entries.
 */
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
  return JSON.stringify({
    ...parsed,
    params: { ...parsed.params, selectedModel: DEFAULT_GEMINI_MODEL_ID },
  });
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
): WriteCallback | undefined {
  for (const arg of args) {
    if (typeof arg === "function") {
      return arg as WriteCallback;
    }
  }
  return undefined;
}

/** Converts a `stream.write` chunk to bytes so framing splits on `0x0a` without UTF-8 corruption. */
function toChunkBuffer(
  chunk: string | Uint8Array,
  args: readonly unknown[],
): Buffer {
  if (typeof chunk !== "string") {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  const encoding =
    typeof args[0] === "string" ? (args[0] as BufferEncoding) : UTF8_ENCODING;
  return Buffer.from(chunk, encoding);
}

/** Splits accumulated bytes on ASCII newline `0x0a` (`\n`), returning complete lines and remainder. */
function splitByteLines(buffer: Buffer): {
  lines: string[];
  remainder: Buffer;
} {
  const lines: string[] = [];
  let start = 0;
  let newlineIndex = buffer.indexOf(NEWLINE_BYTE, start);
  while (newlineIndex !== -1) {
    lines.push(buffer.subarray(start, newlineIndex).toString(UTF8_ENCODING));
    start = newlineIndex + 1;
    newlineIndex = buffer.indexOf(NEWLINE_BYTE, start);
  }
  return {
    lines,
    remainder: start === 0 ? buffer : Buffer.from(buffer.subarray(start)),
  };
}

/** Wraps a bridge stdout stream to filter tracked `model/list` responses on exact byte boundaries. */
function createStdoutModelListFilter(
  stdoutTarget: BridgeStdoutTarget,
  pendingIds: Set<JsonRpcId>,
) {
  let rawOriginalWrite: StdoutWriteFn | null = null;
  let boundOriginalWrite: StdoutWriteFn | null = null;
  let pendingBytes: Buffer = Buffer.alloc(0);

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
      if (pendingIds.size === 0 && pendingBytes.length === 0) {
        return (boundOriginal as (...args: unknown[]) => boolean)(
          chunk,
          ...rest,
        );
      }
      const nextChunk = toChunkBuffer(chunk, rest);
      const combined =
        pendingBytes.length === 0
          ? nextChunk
          : Buffer.concat([pendingBytes, nextChunk]);
      const { lines, remainder } = splitByteLines(combined);
      pendingBytes = remainder;
      const callback = extractWriteCallback(rest);
      if (lines.length === 0) {
        callback?.(null);
        return true;
      }
      let ok = true;
      const lastIndex = lines.length - 1;
      for (let index = 0; index < lines.length; index += 1) {
        const filtered = filterModelListResponseLine(
          lines[index] ?? "",
          pendingIds,
        );
        const isLast = index === lastIndex;
        const written =
          isLast && callback !== undefined
            ? boundOriginal(`${filtered}${NEWLINE}`, callback)
            : boundOriginal(`${filtered}${NEWLINE}`);
        ok = written && ok;
      }
      return ok;
    }) as StdoutWriteFn;
  };

  const restore = (): void => {
    const trailingBytes = pendingBytes;
    pendingBytes = Buffer.alloc(0);
    const filteredTrailing =
      trailingBytes.length > 0
        ? filterModelListResponseLine(
            trailingBytes.toString(UTF8_ENCODING),
            pendingIds,
          )
        : "";
    pendingIds.clear();
    if (rawOriginalWrite === null || boundOriginalWrite === null) {
      return;
    }
    const rawSink = rawOriginalWrite;
    const boundSink = boundOriginalWrite;
    rawOriginalWrite = null;
    boundOriginalWrite = null;
    stdoutTarget.write = rawSink;
    if (filteredTrailing !== "") {
      boundSink(filteredTrailing);
    }
  };

  return { install, restore, writeRawLine };
}

/** Emits a standardized JSON-RPC `INVALID_PARAMS` error rejecting a blocked non-Gemini model. */
function sendBlockedModelError(
  id: unknown,
  writeRawLine: (rawLine: string) => void,
): void {
  if (!isJsonRpcId(id)) {
    return;
  }
  writeRawLine(
    JSON.stringify({
      jsonrpc: JSON_RPC_VERSION,
      id,
      error: {
        code: BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        message: BLOCKED_NON_GEMINI_MODEL_MESSAGE,
      },
    }),
  );
}

/** Enforces Gemini-only models on inbound thread/turn RPCs and tracks `model/list` request ids. */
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
  if (MODEL_GUARDED_METHODS.has(parsed.method)) {
    if (!isRecord(parsed.params) || !isRecord(parsed.params.options)) {
      sendBlockedModelError(parsed.id, writeRawLine);
      return;
    }
    if (hasBlockedModelSelection(parsed.params.options)) {
      sendBlockedModelError(parsed.id, writeRawLine);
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
 * Wraps `experimental_acpProviderBridge` so third-party models (`claude-*`,
 * `gpt-*`, etc.) are invisible in `model/list`, omitted models pin explicitly
 * to `gemini-4-neon`, and blocked selections fail closed before `agy acp`.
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
    hook?.();
    stdoutFilter.restore();
  };

  return experimental_defineProviderBridge({
    start: (context: ProviderBridgeContext): void => {
      stdoutFilter.install();
      innerBridge.start?.(context);
    },
    handleLine: (line: string): void => {
      stdoutFilter.install();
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
