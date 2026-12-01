/**
 * Exercises `createGeminiOnlyProviderBridge` offline with an injectable stdout
 * sink to verify strict Gemini-only catalog filtering, lazy install without
 * `start()`, multi-byte UTF-8 byte framing, omitted-model pinning, and
 * fail-closed rejection on thread/turn RPCs.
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
const UTF8_FOLLOWUP_TEXT = "post-filter · utf8 ✓" as const;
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
function createBridgeTestHarness(callStart: boolean) {
  const forwarded: string[] = [];
  const written: Buffer[] = [];
  let closed = false;
  let callbacksInvoked = 0;

  const baseWrite = ((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ): boolean => {
    written.push(
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk),
    );
    for (const arg of rest) {
      if (typeof arg === "function") {
        callbacksInvoked += 1;
        (arg as (error?: Error | null) => void)(null);
      }
    }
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
  if (callStart) {
    bridge.start?.({ pluginId: "agy", dataDir: "/tmp", tempDir: "/tmp" });
  }

  const readWrittenLines = (): CapturedLine[] =>
    Buffer.concat(written)
      .toString("utf8")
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
    callbacksInvoked: () => callbacksInvoked,
  };
}

/** Verifies `model/list` works even without `start()`, rewrites blocked `selectedModel`, and keeps UTF-8 framing exact. */
function runModelListFilterScenario(expect: ExpectFn): void {
  const harness = createBridgeTestHarness(false);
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
  const modelListLine = `${JSON.stringify({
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
  const followupLine = `${JSON.stringify({
    jsonrpc: JSON_RPC,
    method: "thread/delta",
    params: { text: UTF8_FOLLOWUP_TEXT },
  })}${NEWLINE}`;

  // Split right inside the 2-byte UTF-8 sequence for `·` across the fast-path boundary.
  const combinedBytes = Buffer.from(`${modelListLine}${followupLine}`, "utf8");
  const midDotByteIndex =
    Buffer.byteLength(modelListLine, "utf8") +
    Buffer.from(followupLine, "utf8").indexOf(0xc2) +
    1;
  let callbackCalled = false;
  harness.stdout.write(combinedBytes.subarray(0, CHUNK_SPLIT_INDEX));
  harness.stdout.write(
    combinedBytes.subarray(CHUNK_SPLIT_INDEX, midDotByteIndex),
  );
  harness.stdout.write(combinedBytes.subarray(midDotByteIndex), () => {
    callbackCalled = true;
  });
  harness.bridge.onClose?.();

  const lines = harness.readWrittenLines();
  const result = lines[0]?.parsed.result as {
    models?: Array<{ id: string; isDefault: boolean }>;
    selectedOnlyModels?: Array<{ id: string }>;
  };
  const followupParams = lines[1]?.parsed.params as { text?: string };
  const modelIds = (result.models ?? []).map((model) => model.id);
  const selectedIds = (result.selectedOnlyModels ?? []).map(
    (model) => model.id,
  );
  const neonDefault = result.models?.find(
    (model) => model.id === DEFAULT_GEMINI_MODEL_ID,
  )?.isDefault;

  expect(
    "provider-bridge-model-list-gemini-only",
    forwardedReq.params?.selectedModel === DEFAULT_GEMINI_MODEL_ID &&
      JSON.stringify(modelIds) ===
        JSON.stringify([GEMINI_CARBON_ID, DEFAULT_GEMINI_MODEL_ID]) &&
      JSON.stringify(selectedIds) === JSON.stringify([GEMINI_CARBON_ID]) &&
      neonDefault === true &&
      followupParams?.text === UTF8_FOLLOWUP_TEXT &&
      callbackCalled &&
      harness.callbacksInvoked() === 1 &&
      harness.stdout.write === harness.baseWrite &&
      harness.isClosed(),
    {
      rewrittenSelectedModel: forwardedReq.params?.selectedModel,
      modelIds,
      selectedIds,
      neonDefault,
      utf8Preserved: followupParams?.text === UTF8_FOLLOWUP_TEXT,
      callbackForwarded: callbackCalled && harness.callbacksInvoked() === 1,
      stdoutRestored: harness.stdout.write === harness.baseWrite,
    },
  );
}

/** Serializes a JSON-RPC 2.0 request line cleanly for bridge smoke scenarios. */
function makeRpcRequest(
  id: number,
  method: string,
  params: Record<string, unknown>,
): string {
  return JSON.stringify({ jsonrpc: JSON_RPC, id, method, params });
}

/** Verifies guarded thread/turn RPCs block non-Gemini/malformed models and pin omitted models to Neon. */
function runExecutionGuardScenario(expect: ExpectFn): void {
  const harness = createBridgeTestHarness(true);
  let nextId = 10;

  for (const method of GUARDED_METHODS) {
    harness.bridge.handleLine(
      makeRpcRequest(nextId, method, { options: { model: CLAUDE_OPUS_ID } }),
    );
    nextId += 1;
  }

  for (const badParams of [
    { options: { sessionOptions: { model: GPT_OSS_ID } } },
    { options: { model: 42 } },
    {},
  ]) {
    harness.bridge.handleLine(makeRpcRequest(nextId, "turn/start", badParams));
    nextId += 1;
  }

  const forwardedBeforeAllowed = harness.forwarded.length;
  harness.bridge.handleLine(
    makeRpcRequest(nextId, "thread/start", {
      options: { model: GEMINI_CARBON_ID, sessionOptions: { mode: "auto" } },
    }),
  );
  harness.bridge.handleLine(
    makeRpcRequest(nextId + 1, "thread/resume", { options: {} }),
  );
  harness.bridge.handleLine(
    makeRpcRequest(nextId + 2, "turn/start", { options: { model: "   " } }),
  );
  harness.bridge.onClose?.();

  const forwardedModels = harness.forwarded.map((raw) => {
    const req = JSON.parse(raw) as {
      params?: { options?: { model?: string } };
    };
    return req.params?.options?.model;
  });
  const errorLines = harness.readWrittenLines();
  const expectedRejections = GUARDED_METHODS.length + 3;
  const allRejectedCleanly =
    errorLines.length === expectedRejections &&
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
      JSON.stringify(forwardedModels) ===
        JSON.stringify([
          GEMINI_CARBON_ID,
          DEFAULT_GEMINI_MODEL_ID,
          DEFAULT_GEMINI_MODEL_ID,
        ]) &&
      allRejectedCleanly,
    {
      forwardedBeforeAllowed,
      forwardedModels,
      rejectedCount: errorLines.length,
    },
  );
}

/** Runs strict Gemini-only host provider bridge smoke checks offline. */
export function runProviderBridgeSmokeScenarios(expect: ExpectFn): void {
  runModelListFilterScenario(expect);
  runExecutionGuardScenario(expect);
}
