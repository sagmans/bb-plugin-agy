/**
 * Exercises `createGeminiOnlyProviderBridge` and `createGeminiModelDiscovery`
 * against both a standalone mock ACP subprocess and injectable transports to
 * prove zero non-Gemini `session/set_config_option` probes, exact Gemini
 * reasoning metadata, caching/coalescing, shutdown draining, `authRequired`
 * recovery, and fail-closed `model/list` + thread/turn enforcement.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AvailableModel,
  BRIDGE_JSON_RPC_ERRORS,
  experimental_defineProviderBridge,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  BLOCKED_NON_GEMINI_MODEL_MESSAGE,
  DEFAULT_GEMINI_MODEL_ID,
  PREFERRED_NEON_REASONING_EFFORT,
} from "../src/constants.ts";
import { isAllowedGeminiModelId } from "../src/gemini-policy.ts";
import {
  createGeminiModelDiscovery,
  type GeminiModelDiscovery,
} from "../src/model-list.ts";
import { splitPrimaryModels } from "../src/model-list-config.ts";
import {
  type BridgeStdoutTarget,
  createGeminiOnlyProviderBridge,
} from "../src/provider-bridge.ts";
import {
  CLAUDE_OPUS_ID,
  createMockDiscoveryFixture,
  GEMINI_CARBON_ID,
  GEMINI_ORCHESTRATOR_ID,
  GPT_OSS_ID,
  MOCK_ACP_SERVER_PATH,
} from "./smoke-provider-bridge-fixtures.ts";
import type { ExpectFn } from "./smoke-rpc-scenarios.ts";

const JSON_RPC = "2.0" as const;
const NEWLINE = "\n" as const;
const UTF8_ENCODING = "utf8" as const;
const PROBE_LOG_FILENAME = "probed-models.json" as const;
const RESPONSE_WAIT_TIMEOUT_MS = 5_000 as const;
const POLL_INTERVAL_MS = 10 as const;
const CACHE_EXPIRY_ADVANCE_MS = 120_000 as const;
const SHUTDOWN_DRAIN_DELAY_MS = 35 as const;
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
function createBridgeTestHarness(
  callStart: boolean,
  discovery?: GeminiModelDiscovery,
) {
  const forwarded: string[] = [];
  const written: Buffer[] = [];
  let closed = false;

  const stdout: BridgeStdoutTarget = {
    write: ((chunk: string | Uint8Array): boolean => {
      written.push(
        typeof chunk === "string"
          ? Buffer.from(chunk, UTF8_ENCODING)
          : Buffer.from(chunk),
      );
      return true;
    }) as BridgeStdoutTarget["write"],
  };

  const inner = experimental_defineProviderBridge({
    handleLine: (line) => {
      forwarded.push(line);
    },
    onClose: () => {
      closed = true;
    },
  });

  const bridge = createGeminiOnlyProviderBridge(inner, {
    stdout,
    ...(discovery === undefined ? {} : { discovery }),
  });
  if (callStart) {
    bridge.start?.({ pluginId: "agy", dataDir: "/tmp", tempDir: "/tmp" });
  }

  const readWrittenLines = (): CapturedLine[] =>
    Buffer.concat(written)
      .toString(UTF8_ENCODING)
      .split(NEWLINE)
      .filter((line) => line !== "")
      .map((raw) => ({
        raw,
        parsed: JSON.parse(raw) as Record<string, unknown>,
      }));

  const waitForLineCount = async (
    expected: number,
  ): Promise<CapturedLine[]> => {
    const deadline = Date.now() + RESPONSE_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const lines = readWrittenLines();
      if (lines.length >= expected) {
        return lines;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    return readWrittenLines();
  };

  return {
    bridge,
    forwarded,
    readWrittenLines,
    waitForLineCount,
    isClosed: () => closed,
  };
}

/** Serializes a JSON-RPC 2.0 request line cleanly for bridge smoke scenarios. */
function makeRpcRequest(
  id: number,
  method: string,
  params: Record<string, unknown>,
): string {
  return JSON.stringify({ jsonrpc: JSON_RPC, id, method, params });
}

/** Verifies real-subprocess `model/list` probes ONLY Gemini models even when CLI default is Claude. */
async function runSubprocessDiscoveryScenario(expect: ExpectFn): Promise<void> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "agy-bridge-smoke-"));
  const probeLogPath = path.join(tempDir, PROBE_LOG_FILENAME);
  const harness = createBridgeTestHarness(false);
  try {
    harness.bridge.handleLine(
      makeRpcRequest(1, "model/list", {
        cwd: tempDir,
        providerOptions: {
          reasoningProbePriorityModelIds: [DEFAULT_GEMINI_MODEL_ID],
          acpLaunchSpec: {
            displayName: "Antigravity",
            command: process.execPath,
            args: [MOCK_ACP_SERVER_PATH],
            env: { SMOKE_PROBE_LOG: probeLogPath },
          },
        },
      }),
    );
    const lines = await harness.waitForLineCount(1);
    harness.bridge.onClose?.();

    const result = lines[0]?.parsed.result as {
      models?: AvailableModel[];
      selectedOnlyModels?: AvailableModel[];
    };
    const probed = JSON.parse(
      await readFile(probeLogPath, UTF8_ENCODING),
    ) as string[];
    const models = result?.models ?? [];
    const neon = models.find((model) => model.id === DEFAULT_GEMINI_MODEL_ID);
    const carbon = models.find((model) => model.id === GEMINI_CARBON_ID);
    const orchestrator = models.find(
      (model) => model.id === GEMINI_ORCHESTRATOR_ID,
    );

    expect(
      "provider-bridge-model-list-gemini-only-subprocess",
      harness.forwarded.length === 0 &&
        probed.length === 3 &&
        probed.every((modelId) => isAllowedGeminiModelId(modelId)) &&
        JSON.stringify(models.map((model) => model.id)) ===
          JSON.stringify([
            DEFAULT_GEMINI_MODEL_ID,
            GEMINI_CARBON_ID,
            GEMINI_ORCHESTRATOR_ID,
          ]) &&
        neon?.isDefault === true &&
        neon.defaultReasoningEffort === PREFERRED_NEON_REASONING_EFFORT &&
        neon.supportedReasoningEfforts.length === 4 &&
        neon.sessionOptions?.[0]?.id === "mode" &&
        carbon?.reasoningDiscovery === "known" &&
        carbon.supportedReasoningEfforts.length === 3 &&
        orchestrator?.reasoningDiscovery === "known" &&
        orchestrator.supportedReasoningEfforts.length === 0 &&
        harness.isClosed(),
      {
        forwardedCount: harness.forwarded.length,
        probed,
        modelIds: models.map((model) => model.id),
        neonEffort: neon?.defaultReasoningEffort,
        carbonEffortCount: carbon?.supportedReasoningEfforts.length,
      },
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Verifies coalescing, empty-result cache bypass, invalid params, and `authRequired` recovery. */
async function runCacheAndAuthRecoveryScenario(
  expect: ExpectFn,
): Promise<void> {
  const fixture = createMockDiscoveryFixture();
  const harness = createBridgeTestHarness(true, fixture.discovery);
  harness.bridge.handleLine(makeRpcRequest(1, "model/list", {}));
  harness.bridge.handleLine(makeRpcRequest(2, "model/list", {}));
  await harness.waitForLineCount(2);
  harness.bridge.handleLine(makeRpcRequest(3, "model/list", {}));
  await harness.waitForLineCount(3);
  const spawnsAfterCachedFull = fixture.getSpawnCount();

  harness.bridge.handleLine(
    makeRpcRequest(4, "model/list", { selectedModel: CLAUDE_OPUS_ID }),
  );
  await harness.waitForLineCount(4);

  // Expire cache: run #3 returns empty models and must NOT be cached, so run #4 hits auth error.
  fixture.advanceClock(CACHE_EXPIRY_ADVANCE_MS);
  harness.bridge.handleLine(makeRpcRequest(5, "model/list", {}));
  await harness.waitForLineCount(5);
  harness.bridge.handleLine(makeRpcRequest(6, "model/list", {}));
  await harness.waitForLineCount(6);
  harness.bridge.handleLine(
    makeRpcRequest(7, "model/list", { selectedModel: 42 }),
  );
  const lines = await harness.waitForLineCount(7);
  harness.bridge.onClose?.();

  const authError = lines[5]?.parsed.error as {
    code?: number;
    data?: { recovery?: { kind?: string; retryable?: boolean } };
  };
  const invalidParamsError = lines[6]?.parsed.error as { code?: number };
  const split = splitPrimaryModels(
    [
      {
        id: DEFAULT_GEMINI_MODEL_ID,
        model: DEFAULT_GEMINI_MODEL_ID,
        displayName: "Neon",
        description: "",
        reasoningDiscovery: "known",
        supportedReasoningEfforts: [],
        defaultReasoningEffort: PREFERRED_NEON_REASONING_EFFORT,
        isDefault: true,
      },
      {
        id: GEMINI_CARBON_ID,
        model: GEMINI_CARBON_ID,
        displayName: "Carbon",
        description: "",
        reasoningDiscovery: "known",
        supportedReasoningEfforts: [],
        defaultReasoningEffort: "high",
        isDefault: false,
      },
    ],
    [GEMINI_CARBON_ID],
  );

  expect(
    "provider-bridge-model-list-cache-and-auth-recovery",
    spawnsAfterCachedFull === 1 &&
      fixture.getSpawnCount() === 4 &&
      fixture.probedModels.every((modelId) =>
        isAllowedGeminiModelId(modelId),
      ) &&
      JSON.stringify(fixture.probedModels) ===
        JSON.stringify([
          DEFAULT_GEMINI_MODEL_ID,
          GEMINI_CARBON_ID,
          DEFAULT_GEMINI_MODEL_ID,
        ]) &&
      authError?.code === BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR &&
      authError.data?.recovery?.kind === "authRequired" &&
      authError.data?.recovery?.retryable === false &&
      invalidParamsError?.code === BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS &&
      split.models[0]?.id === GEMINI_CARBON_ID &&
      split.models[0]?.isDefault === true &&
      split.selectedOnlyModels[0]?.isDefault === false,
    {
      spawnsAfterCachedFull,
      totalSpawns: fixture.getSpawnCount(),
      probedModels: fixture.probedModels,
      authRecovery: authError?.data?.recovery,
      invalidParamsCode: invalidParamsError?.code,
    },
  );
}

/** Verifies shutdown waits even when `client.stop()` is already mid-teardown inside `finally`. */
async function runShutdownDrainScenario(expect: ExpectFn): Promise<void> {
  let stopCompleted = false;
  let closedBeforeDrain = false;
  let releaseStop: (() => void) | null = null;
  let stopPromise: Promise<void> | null = null;
  const discovery = createGeminiModelDiscovery({
    resolveCwd: async () => "/tmp",
    spawnClient: () => ({
      request: async () => ({ protocolVersion: 1 }),
      stop: () => {
        stopPromise ??= new Promise<void>((resolve) => {
          releaseStop = () => {
            stopCompleted = true;
            resolve();
          };
        });
        return stopPromise;
      },
    }),
  });
  const harness = createBridgeTestHarness(true, discovery);
  harness.bridge.handleLine(makeRpcRequest(1, "model/list", {}));
  const waitDeadline = Date.now() + RESPONSE_WAIT_TIMEOUT_MS;
  while (releaseStop === null && Date.now() < waitDeadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  // Fire shutdown while `executeDiscovery` is already awaiting `client.stop()` in `finally`.
  harness.bridge.onClose?.();
  closedBeforeDrain = harness.isClosed();
  setTimeout(() => {
    releaseStop?.();
  }, SHUTDOWN_DRAIN_DELAY_MS);
  const deadline = Date.now() + RESPONSE_WAIT_TIMEOUT_MS;
  while (!harness.isClosed() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  expect(
    "provider-bridge-shutdown-drains-active-discovery",
    !closedBeforeDrain && stopCompleted && harness.isClosed(),
    { closedBeforeDrain, stopCompleted, closedAfterDrain: harness.isClosed() },
  );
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
export async function runProviderBridgeSmokeScenarios(
  expect: ExpectFn,
): Promise<void> {
  await runSubprocessDiscoveryScenario(expect);
  await runCacheAndAuthRecoveryScenario(expect);
  await runShutdownDrainScenario(expect);
  runExecutionGuardScenario(expect);
}
