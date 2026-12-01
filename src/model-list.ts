/**
 * Orchestrates Gemini-only ACP `model/list` discovery directly over unmodified
 * `agy acp` stdio with shared setup deadlines, per-key in-flight coalescing,
 * non-empty 60s caching, `authRequired` recovery mapping, and teardown tracking
 * that keeps stopping clients registered until `stop()` settles.
 */

import { stat } from "node:fs/promises";
import {
  type AvailableModel,
  BRIDGE_JSON_RPC_ERRORS,
  experimental_BridgeRecoveryError,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  type AcpDiscoveryClient,
  type AcpDiscoverySpawnSpec,
  AcpJsonRpcError,
  spawnAcpDiscoveryClient,
} from "./acp-discovery-client.ts";
import {
  ACP_CLIENT_INFO,
  ACP_CLIENT_PROTOCOL_VERSION,
  AGY_AUTH_REQUIRED_DISCOVERY_MESSAGE,
  AGY_AUTH_REQUIRED_MARKER,
  LOG_PREFIX,
  MODEL_LIST_CACHE_TTL_MS,
  MODEL_LIST_REASONING_TIMEOUT_MS,
  MODEL_LIST_TIMEOUT_MS,
} from "./constants.ts";
import {
  filterGeminiModelEntries,
  isAllowedGeminiModelId,
  type ModelListResult,
  type ParsedDiscoveryRequest,
} from "./gemini-policy.ts";
import {
  acpConfigStateResponseSchema,
  acpSessionNewResponseSchema,
  buildGeminiModelsFromOptions,
  buildReasoningSupport,
  extractSessionOptions,
  findFastOption,
  findModelOption,
  findThoughtLevelOption,
  type ParsedConfigOption,
  type ParsedSelectChoice,
  type ParsedSelectConfigOption,
  parseLegacySessionModels,
  type ReasoningSupport,
  selectGeminiModelsToProbe,
  splitPrimaryModels,
} from "./model-list-config.ts";

const MAX_REASONING_PROBE_ATTEMPTS = 2 as const;
const AUTH_REQUIRED_RECOVERY_KIND = "authRequired" as const;
const ACP_INITIALIZE_METHOD = "initialize" as const;
const ACP_SESSION_NEW_METHOD = "session/new" as const;
const ACP_SET_CONFIG_OPTION_METHOD = "session/set_config_option" as const;
const DISPOSED_DISCOVERY_MESSAGE = "ACP model discovery was disposed." as const;
const REDACTED_AUTH_LOG_CAUSE = "authentication-required" as const;

interface CachedDiscoveryEntry {
  readonly key: string;
  readonly fetchedAt: number;
  readonly result: ModelListResult;
}

/** Lifecycle-aware discovery handle allowing bridge shutdown to drain active subprocesses. */
export interface GeminiModelDiscovery {
  readonly discover: (
    request: ParsedDiscoveryRequest,
  ) => Promise<ModelListResult>;
  readonly hasActive: () => boolean;
  readonly dispose: () => Promise<void>;
}

/** Injectable hooks enabling deterministic offline and mock-subprocess smoke checks. */
export interface GeminiModelDiscoveryDeps {
  readonly spawnClient?: (spec: AcpDiscoverySpawnSpec) => AcpDiscoveryClient;
  readonly resolveCwd?: (cwd?: string) => Promise<string>;
  readonly presentModel?: (model: AvailableModel) => AvailableModel;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly timeoutMs?: number;
  readonly reasoningTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/** Validates an optional workspace path as a real directory before spawning `agy acp`. */
async function defaultResolveCwd(requested?: string): Promise<string> {
  if (requested === undefined) {
    return process.cwd();
  }
  const stats = await stat(requested).catch(() => null);
  return stats?.isDirectory() === true ? requested : process.cwd();
}

/** Computes a stable cache and coalescing key with canonicalized `launchEnv` key order. */
function buildDiscoveryCacheKey(
  request: ParsedDiscoveryRequest,
  cwd: string,
): string {
  const sortedEnv = Object.entries(request.launchEnv).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify([
    request.command,
    request.args,
    sortedEnv,
    cwd,
    request.priorityIds,
    request.primaryModels,
  ]);
}

/** Checks both ACP error message and optional structured `data` for auth-required markers. */
function isAcpAuthRequiredError(error: unknown): boolean {
  if (
    !(error instanceof AcpJsonRpcError) ||
    error.code !== BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR
  ) {
    return false;
  }
  if (error.message.includes(AGY_AUTH_REQUIRED_MARKER)) {
    return true;
  }
  if (error.data === undefined) {
    return false;
  }
  try {
    return JSON.stringify(error.data).includes(AGY_AUTH_REQUIRED_MARKER);
  } catch {
    return false;
  }
}

/** Maps ACP `-32000` authentication errors onto BB's `BridgeRecoveryError` without leaking raw URLs. */
function rethrowIfAuthRequired(error: unknown): never {
  if (isAcpAuthRequiredError(error)) {
    throw new experimental_BridgeRecoveryError({
      code: BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      message: AGY_AUTH_REQUIRED_DISCOVERY_MESSAGE,
      recovery: {
        kind: AUTH_REQUIRED_RECOVERY_KIND,
        message: AGY_AUTH_REQUIRED_DISCOVERY_MESSAGE,
        retryable: false,
      },
      cause: error,
    });
  }
  throw error;
}

/** Switches an ACP discovery session to one allowed Gemini model and reads its thinking options. */
async function probeSingleGeminiModel(
  client: AcpDiscoveryClient,
  sessionId: string,
  configId: string,
  modelId: string,
  deadline: number,
  now: () => number,
): Promise<ReasoningSupport | null> {
  for (let attempt = 0; attempt < MAX_REASONING_PROBE_ATTEMPTS; attempt += 1) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return null;
    }
    const raw = await client.request(
      ACP_SET_CONFIG_OPTION_METHOD,
      { sessionId, configId, value: modelId },
      remainingMs,
    );
    const parsed = acpConfigStateResponseSchema.safeParse(raw);
    const nextOptions = parsed.success ? (parsed.data.configOptions ?? []) : [];
    if (findModelOption(nextOptions)?.currentValue !== modelId) {
      continue;
    }
    return buildReasoningSupport(
      findThoughtLevelOption(nextOptions),
      findFastOption(nextOptions),
    );
  }
  return null;
}

/** Captures initial reasoning metadata and probes remaining allowed Gemini models within budget. */
async function probeGeminiReasoningSupport(args: {
  readonly client: AcpDiscoveryClient;
  readonly sessionId?: string;
  readonly modelOption: ParsedSelectConfigOption;
  readonly geminiOptions: readonly ParsedSelectChoice[];
  readonly initialConfigOptions: readonly ParsedConfigOption[];
  readonly priorityIds: readonly string[];
  readonly selectedModel?: string;
  readonly reasoningTimeoutMs: number;
  readonly now: () => number;
}): Promise<Map<string, ReasoningSupport>> {
  const supportByModel = new Map<string, ReasoningSupport>();
  const current = args.modelOption.currentValue;
  if (
    current !== undefined &&
    args.geminiOptions.some((choice) => choice.value === current)
  ) {
    supportByModel.set(
      current,
      buildReasoningSupport(
        findThoughtLevelOption(args.initialConfigOptions),
        findFastOption(args.initialConfigOptions),
      ),
    );
  }
  if (args.sessionId === undefined) {
    return supportByModel;
  }
  const toProbe = selectGeminiModelsToProbe(
    args.geminiOptions,
    new Set(supportByModel.keys()),
    args.priorityIds,
    args.selectedModel,
  );
  const deadline = args.now() + args.reasoningTimeoutMs;
  for (const choice of toProbe) {
    if (deadline - args.now() <= 0) {
      break;
    }
    try {
      const support = await probeSingleGeminiModel(
        args.client,
        args.sessionId,
        args.modelOption.id,
        choice.value,
        deadline,
        args.now,
      );
      if (support !== null) {
        supportByModel.set(choice.value, support);
      }
    } catch (error) {
      const safeCause = isAcpAuthRequiredError(error)
        ? REDACTED_AUTH_LOG_CAUSE
        : error instanceof Error
          ? error.message
          : String(error);
      console.error(
        `${LOG_PREFIX} op=agy.model_list.probe model=${choice.value} cause=${safeCause}`,
      );
      // Abort remaining probes immediately on deadline expiry or transport death.
      if (!(error instanceof AcpJsonRpcError) || args.now() >= deadline) {
        break;
      }
    }
  }
  return supportByModel;
}

/** Runs `initialize` + `session/new` under one shared setup deadline and probes only Gemini models. */
async function discoverSessionCatalog(args: {
  readonly client: AcpDiscoveryClient;
  readonly request: ParsedDiscoveryRequest;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly reasoningTimeoutMs: number;
  readonly now: () => number;
  readonly presentModel?: (model: AvailableModel) => AvailableModel;
}): Promise<ModelListResult> {
  const setupDeadline = args.now() + args.timeoutMs;
  await args.client
    .request(
      ACP_INITIALIZE_METHOD,
      {
        protocolVersion: ACP_CLIENT_PROTOCOL_VERSION,
        clientInfo: ACP_CLIENT_INFO,
        clientCapabilities: {},
      },
      args.timeoutMs,
    )
    .catch(rethrowIfAuthRequired);
  const sessionTimeoutMs = setupDeadline - args.now();
  if (sessionTimeoutMs <= 0) {
    throw new Error(
      `ACP discovery "${ACP_SESSION_NEW_METHOD}" timed out after ${args.timeoutMs} ms.`,
    );
  }
  const sessionNew = await args.client
    .request(
      ACP_SESSION_NEW_METHOD,
      { cwd: args.cwd, mcpServers: [] },
      sessionTimeoutMs,
    )
    .catch(rethrowIfAuthRequired);
  const parsedSession = acpSessionNewResponseSchema.safeParse(sessionNew);
  const session = parsedSession.success ? parsedSession.data : undefined;
  const configOptions = session?.configOptions ?? [];
  const sessionOptions = extractSessionOptions(configOptions);
  const modelOption = findModelOption(configOptions);
  const geminiOptions = (modelOption?.options ?? []).filter((choice) =>
    isAllowedGeminiModelId(choice.value),
  );
  const models =
    modelOption !== undefined && geminiOptions.length > 0
      ? buildGeminiModelsFromOptions(
          geminiOptions,
          modelOption.currentValue,
          await probeGeminiReasoningSupport({
            client: args.client,
            sessionId: session?.sessionId,
            modelOption,
            geminiOptions,
            initialConfigOptions: configOptions,
            priorityIds: args.request.priorityIds,
            selectedModel: args.request.selectedModel,
            reasoningTimeoutMs: args.reasoningTimeoutMs,
            now: args.now,
          }),
        )
      : parseLegacySessionModels(session?.models);
  const presented = models.map((model) => {
    const next =
      args.presentModel === undefined ? model : args.presentModel(model);
    return sessionOptions.length === 0
      ? next
      : { ...next, sessionOptions: [...sessionOptions] };
  });
  return splitPrimaryModels(
    filterGeminiModelEntries(presented),
    args.request.primaryModels,
  );
}

/** Stops every tracked client and removes each handle only after teardown settles. */
function stopTrackedClients(
  activeClients: Set<AcpDiscoveryClient>,
): Promise<void> {
  return Promise.allSettled(
    [...activeClients].map((client) =>
      client.stop().finally(() => {
        activeClients.delete(client);
      }),
    ),
  ).then(() => {});
}

/** Runs one discovery session while keeping the client registered through `stop()`. */
async function runTrackedDiscovery(args: {
  readonly activeClients: Set<AcpDiscoveryClient>;
  readonly spawnClient: (spec: AcpDiscoverySpawnSpec) => AcpDiscoveryClient;
  readonly request: ParsedDiscoveryRequest;
  readonly cwd: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly reasoningTimeoutMs: number;
  readonly now: () => number;
  readonly presentModel?: (model: AvailableModel) => AvailableModel;
}): Promise<ModelListResult> {
  const client = args.spawnClient({
    command: args.request.command,
    args: args.request.args,
    cwd: args.cwd,
    env: args.baseEnv,
    launchEnv: args.request.launchEnv,
  });
  args.activeClients.add(client);
  try {
    return await discoverSessionCatalog({
      client,
      request: args.request,
      cwd: args.cwd,
      timeoutMs: args.timeoutMs,
      reasoningTimeoutMs: args.reasoningTimeoutMs,
      now: args.now,
      presentModel: args.presentModel,
    });
  } finally {
    try {
      await client.stop();
    } finally {
      args.activeClients.delete(client);
    }
  }
}

/**
 * Builds a Gemini-only ACP model discovery runner with 60s non-empty caching,
 * per-key in-flight coalescing, and awaitable subprocess disposal that keeps
 * stopping clients tracked until teardown settles.
 */
export function createGeminiModelDiscovery(
  deps: GeminiModelDiscoveryDeps = {},
): GeminiModelDiscovery {
  const spawnClient = deps.spawnClient ?? spawnAcpDiscoveryClient;
  const resolveCwd = deps.resolveCwd ?? defaultResolveCwd;
  const now = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? MODEL_LIST_CACHE_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? MODEL_LIST_TIMEOUT_MS;
  const reasoningTimeoutMs =
    deps.reasoningTimeoutMs ?? MODEL_LIST_REASONING_TIMEOUT_MS;
  const baseEnv = deps.env ?? process.env;
  const activeClients = new Set<AcpDiscoveryClient>();
  const inFlightByKey = new Map<string, Promise<ModelListResult>>();
  let cached: CachedDiscoveryEntry | null = null;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const executeDiscovery = (
    request: ParsedDiscoveryRequest,
    cwd: string,
  ): Promise<ModelListResult> => {
    if (disposed) {
      return Promise.reject(new Error(DISPOSED_DISCOVERY_MESSAGE));
    }
    return runTrackedDiscovery({
      activeClients,
      spawnClient,
      request,
      cwd,
      baseEnv,
      timeoutMs,
      reasoningTimeoutMs,
      now,
      presentModel: deps.presentModel,
    });
  };

  const discover = async (
    request: ParsedDiscoveryRequest,
  ): Promise<ModelListResult> => {
    if (disposed) {
      throw new Error(DISPOSED_DISCOVERY_MESSAGE);
    }
    const cwd = await resolveCwd(request.requestedCwd);
    if (request.selectedModel !== undefined) {
      return executeDiscovery(request, cwd);
    }
    const cacheKey = buildDiscoveryCacheKey(request, cwd);
    if (
      cached !== null &&
      cached.key === cacheKey &&
      now() - cached.fetchedAt < cacheTtlMs
    ) {
      return cached.result;
    }
    const existing = inFlightByKey.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }
    const promise = executeDiscovery(request, cwd).then((result) => {
      const hasModels =
        result.models.length > 0 || result.selectedOnlyModels.length > 0;
      if (!disposed && hasModels) {
        cached = { key: cacheKey, fetchedAt: now(), result };
      }
      return result;
    });
    inFlightByKey.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (inFlightByKey.get(cacheKey) === promise) {
        inFlightByKey.delete(cacheKey);
      }
    }
  };

  const dispose = (): Promise<void> => {
    disposed = true;
    cached = null;
    inFlightByKey.clear();
    disposePromise ??= stopTrackedClients(activeClients);
    return disposePromise;
  };

  return { discover, hasActive: () => activeClients.size > 0, dispose };
}
