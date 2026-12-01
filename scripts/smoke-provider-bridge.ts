/**
 * Exercises `createGeminiOnlyProviderBridge` offline with an injectable stdout
 * sink to verify strict Gemini-only catalog filtering, chunked UTF-8 framing,
 * default-model promotion, and fail-closed rejection on thread/turn RPCs.
 */

import {
  BRIDGE_JSON_RPC_ERRORS,
  experimental_defineProviderBridge,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  BLOCKED_NON_GEMINI_MODEL_MESSAGE,
  DEFAULT_GEMINI_MODEL_ID,
} from "../src/constants.ts";
import {
  type BridgeStdoutTarget,
  createGeminiOnlyProviderBridge,
  isAllowedGeminiModelId,
} from "../src/provider-bridge.ts";
import type { ExpectFn } from "./smoke-rpc-scenarios.ts";

const JSON_RPC = "2.0" as const;
const NEWLINE = "\n" as const;
const GEMINI_CARBON_ID = "gemini-4-carbon" as const;
const CLAUDE_OPUS_ID = "claude-opus-5-5" as const;
const GPT_OSS_ID = "gpt-oss-120b-medium" as const;
const CHUNK_SPLIT_INDEX = 45 as const;
const GUARDED_METHODS = [
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
] as const;

interface CapturedLine {
  readonly raw: string;
  readonly parsed: Record<string, unknown>;
}

/** Creates an isolated stdout capture target and fake inner bridge for deterministic testing. */
function createBridgeTestHarness() {
  const forwarded: string[] = [];
  const written: string[] = [];
  let closed = false;

  const baseWrite = ((chunk: string | Uint8Array): boolean => {
    written.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  }) as BridgeStdoutTarget["write"];

  const stdout: BridgeStdoutTarget = { write: baseWrite };
  const inner = experimental_defineProviderBridge({
    handleLine: (line) => {
      forwarded.push(line);
    },
    onClose: () => {
      closed = true;
    },
  });

  const bridge = createGeminiOnlyProviderBridge(inner, { stdout });
  bridge.start?.({ pluginId: "agy", dataDir: "/tmp", tempDir: "/tmp" });

  const readWrittenLines = (): CapturedLine[] =>
    written
      .join("")
      .split(NEWLINE)
      .filter((line) => line !== "")
      .map((raw) => ({
        raw,
        parsed: JSON.parse(raw) as Record<string, unknown>,
      }));

  return {
    bridge,
    stdout,
    baseWrite,
    forwarded,
    readWrittenLines,
    isClosed: () => closed,
  };
}

/** Verifies `model/list` strips non-Gemini models across chunked writes and promotes Neon default. */
function runModelListFilterScenario(expect: ExpectFn): void {
  const harness = createBridgeTestHarness();
  harness.bridge.handleLine(
    JSON.stringify({
      jsonrpc: JSON_RPC,
      id: 1,
      method: "model/list",
      params: { selectedModel: CLAUDE_OPUS_ID, cwd: "/tmp" },
    }),
  );

  const forwardedReq = JSON.parse(harness.forwarded[0] ?? "{}") as {
    params?: Record<string, unknown>;
  };
  const payload = `${JSON.stringify({
    jsonrpc: JSON_RPC,
    id: 1,
    result: {
      models: [
        { id: CLAUDE_OPUS_ID, model: CLAUDE_OPUS_ID, isDefault: true },
        { id: GEMINI_CARBON_ID, model: GEMINI_CARBON_ID, isDefault: false },
        {
          id: DEFAULT_GEMINI_MODEL_ID,
          model: DEFAULT_GEMINI_MODEL_ID,
          isDefault: false,
        },
        { id: GPT_OSS_ID, model: GPT_OSS_ID, isDefault: false },
      ],
      selectedOnlyModels: [
        { id: CLAUDE_OPUS_ID, model: CLAUDE_OPUS_ID, isDefault: false },
        { id: GEMINI_CARBON_ID, model: GEMINI_CARBON_ID, isDefault: false },
      ],
    },
  })}${NEWLINE}`;

  const rawBytes = Buffer.from(payload, "utf8");
  harness.stdout.write(rawBytes.subarray(0, CHUNK_SPLIT_INDEX));
  harness.stdout.write(rawBytes.subarray(CHUNK_SPLIT_INDEX));
  harness.bridge.onClose?.();

  const lines = harness.readWrittenLines();
  const result = lines[0]?.parsed.result as {
    models?: Array<{ id: string; isDefault: boolean }>;
    selectedOnlyModels?: Array<{ id: string }>;
  };
  const modelIds = (result.models ?? []).map((model) => model.id);
  const selectedIds = (result.selectedOnlyModels ?? []).map(
    (model) => model.id,
  );
  const neonDefault = result.models?.find(
    (model) => model.id === DEFAULT_GEMINI_MODEL_ID,
  )?.isDefault;

  expect(
    "provider-bridge-model-list-gemini-only",
    forwardedReq.params?.selectedModel === undefined &&
      JSON.stringify(modelIds) ===
        JSON.stringify([GEMINI_CARBON_ID, DEFAULT_GEMINI_MODEL_ID]) &&
      JSON.stringify(selectedIds) === JSON.stringify([GEMINI_CARBON_ID]) &&
      neonDefault === true &&
      harness.stdout.write === harness.baseWrite &&
      harness.isClosed(),
    {
      selectedModelStripped: forwardedReq.params?.selectedModel === undefined,
      modelIds,
      selectedIds,
      neonDefault,
      stdoutRestored: harness.stdout.write === harness.baseWrite,
    },
  );
}

/** Verifies every guarded thread/turn RPC blocks non-Gemini models and allows Gemini or omitted models. */
function runExecutionGuardScenario(expect: ExpectFn): void {
  const harness = createBridgeTestHarness();
  let nextId = 10;

  for (const method of GUARDED_METHODS) {
    harness.bridge.handleLine(
      JSON.stringify({
        jsonrpc: JSON_RPC,
        id: nextId,
        method,
        params: { options: { model: CLAUDE_OPUS_ID } },
      }),
    );
    nextId += 1;
  }

  harness.bridge.handleLine(
    JSON.stringify({
      jsonrpc: JSON_RPC,
      id: nextId,
      method: "turn/start",
      params: { options: { sessionOptions: { model: GPT_OSS_ID } } },
    }),
  );
  nextId += 1;

  const forwardedBeforeAllowed = harness.forwarded.length;
  harness.bridge.handleLine(
    JSON.stringify({
      jsonrpc: JSON_RPC,
      id: nextId,
      method: "thread/start",
      params: {
        options: {
          model: DEFAULT_GEMINI_MODEL_ID,
          sessionOptions: { mode: "auto" },
        },
      },
    }),
  );
  harness.bridge.handleLine(
    JSON.stringify({
      jsonrpc: JSON_RPC,
      id: nextId + 1,
      method: "turn/start",
      params: { options: {} },
    }),
  );
  harness.bridge.onClose?.();

  const errorLines = harness.readWrittenLines();
  const allRejectedCleanly =
    errorLines.length === GUARDED_METHODS.length + 1 &&
    errorLines.every(({ parsed }) => {
      const error = parsed.error as { code?: number; message?: string };
      return (
        error.code === BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS &&
        error.message === BLOCKED_NON_GEMINI_MODEL_MESSAGE
      );
    });

  expect(
    "provider-bridge-blocks-non-gemini-execution",
    isAllowedGeminiModelId(DEFAULT_GEMINI_MODEL_ID) &&
      !isAllowedGeminiModelId(CLAUDE_OPUS_ID) &&
      !isAllowedGeminiModelId(GPT_OSS_ID) &&
      forwardedBeforeAllowed === 0 &&
      harness.forwarded.length === 2 &&
      allRejectedCleanly,
    {
      forwardedBeforeAllowed,
      forwardedAllowedCount: harness.forwarded.length,
      rejectedCount: errorLines.length,
    },
  );
}

/** Runs strict Gemini-only host provider bridge smoke checks offline. */
export function runProviderBridgeSmokeScenarios(expect: ExpectFn): void {
  runModelListFilterScenario(expect);
  runExecutionGuardScenario(expect);
}
