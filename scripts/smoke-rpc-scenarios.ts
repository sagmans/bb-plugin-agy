/**
 * Exercises non-spawning host dialect account/usage hooks, private host quota
 * cache coalescing, and server `UsageSource` passive suppression, cooldowns,
 * window label mapping, and host removal/disconnect states offline.
 */

import type { ProviderUsageResult } from "@get-bb/plugin-sdk/provider-bridge";
import {
  AGY_COMMAND,
  HTTP_NOT_FOUND,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ID,
} from "../src/constants.ts";
import {
  AgyAccountProbeError,
  createAntigravityDialect,
  createHostUsageReader,
} from "../src/dialect.ts";
import {
  DISCONNECTED_HOST_MESSAGE,
  type HostUsagePayload,
  REMOVED_RESOURCE_MESSAGE,
  resourceId,
} from "../src/usage-rpc-contract.ts";
import { UsageSource, type UsageSourceBackend } from "../src/usage-source.ts";

export type ExpectFn = (name: string, passed: boolean, detail: unknown) => void;

const HOST_ID = "host_local" as const;
const HOST_NAME = "Local Mac" as const;
const CONNECTED_STATUS = "connected" as const;
const DISCONNECTED_STATUS = "disconnected" as const;
const NOT_FOUND_ERROR_TEXT = "Host not found" as const;
const TRANSIENT_PROBE_ERROR_TEXT = "probe failed" as const;
const TEST_CACHE_TTL_MS = 10_000 as const;
const PAST_TTL_CLOCK_MS = 15_000 as const;
const WITHIN_TTL_CLOCK_MS = 5_000 as const;
const TEST_COOLDOWN_MS = 300_000 as const;
const WITHIN_COOLDOWN_MS = 60_000 as const;
const PAST_COOLDOWN_MS = 301_000 as const;
const INITIAL_CLOCK_MS = 1_000 as const;
const ZERO_CALLS = 0 as const;
const ONE_CALL = 1 as const;
const TWO_CALLS = 2 as const;
const UNGATE_DELAY_MS = 10 as const;

const BRIDGE_WINDOWS_FIXTURE = [
  { label: "Weekly · Gemini", usedPercent: 1, resetsAt: null },
  { label: "5 hours · Gemini", usedPercent: 5, resetsAt: null },
  { label: "Weekly · Claude/GPT", usedPercent: 10, resetsAt: null },
  { label: "5 hours · Claude/GPT", usedPercent: 25, resetsAt: null },
] as const;

const EXPECTED_MAPPED_WINDOWS = [
  {
    kind: "weekly",
    label: "Weekly · Gemini",
    model: "Gemini",
    usedPercent: 1,
  },
  { kind: "custom", label: "5h · Gemini", model: null, usedPercent: 5 },
  {
    kind: "weekly",
    label: "Weekly · Claude/GPT",
    model: "Claude/GPT",
    usedPercent: 10,
  },
  { kind: "custom", label: "5h · Claude/GPT", model: null, usedPercent: 25 },
] as const;

/** Models BB's HTTP-status-tagged host lookup failure without `Object.assign` mutation. */
class HttpStatusError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

/** Verifies `readAccount` checks executable presence and bridge `readUsage` never spawns. */
async function runDialectMaintenanceScenarios(expect: ExpectFn): Promise<void> {
  const installedDialect = createAntigravityDialect({
    resolveCommand: async () => AGY_COMMAND,
  });

  const okAccount = await installedDialect.maintenance?.readAccount();
  const bridgeUsage = await installedDialect.maintenance?.readUsage();
  expect(
    "dialect-account-and-bridge-usage-no-spawn",
    okAccount?.email === null && bridgeUsage?.supported === false,
    { okAccount, bridgeUsage },
  );

  const missingDialect = createAntigravityDialect({
    resolveCommand: async () => null,
  });
  let caughtStatus: string | null = null;
  try {
    await missingDialect.maintenance?.readAccount();
  } catch (error) {
    if (error instanceof AgyAccountProbeError) {
      caughtStatus = error.status;
    }
  }
  expect("dialect-account-missing-binary", caughtStatus === "not_installed", {
    caughtStatus,
  });
}

/**
 * Verifies the private host quota reader reuses unsettled probes past TTL,
 * evicts failed probes, and measures cache TTL from probe completion.
 */
async function runHostUsageCacheScenarios(expect: ExpectFn): Promise<void> {
  let clock: number = INITIAL_CLOCK_MS;
  let spawnCount = 0;
  let resolveSlowProbe: ((value: ProviderUsageResult) => void) | undefined;

  const readHostUsage = createHostUsageReader({
    now: () => clock,
    cacheTtlMs: TEST_CACHE_TTL_MS,
    resolveCommand: async () => AGY_COMMAND,
    readUsage: () => {
      spawnCount += 1;
      if (spawnCount <= TWO_CALLS) {
        return new Promise((resolve) => {
          resolveSlowProbe = resolve;
        });
      }
      return Promise.resolve({
        supported: true,
        usage: {
          status: "ok",
          accountEmail: null,
          planLabel: null,
          windows: [],
        },
      });
    },
  });

  const firstCall = readHostUsage();
  await Promise.resolve();
  clock += PAST_TTL_CLOCK_MS;
  const secondCallWhileUnsettled = readHostUsage();
  const dedupedPastTtl = spawnCount === ONE_CALL;
  resolveSlowProbe?.({
    supported: true,
    usage: {
      status: "error",
      message: TRANSIENT_PROBE_ERROR_TEXT,
      accountEmail: null,
      planLabel: null,
    },
  });
  await Promise.all([firstCall, secondCallWhileUnsettled]);

  const slowOkCall = readHostUsage();
  await Promise.resolve();
  clock += PAST_TTL_CLOCK_MS;
  resolveSlowProbe?.({
    supported: true,
    usage: { status: "ok", accountEmail: null, planLabel: null, windows: [] },
  });
  await slowOkCall;
  clock += WITHIN_TTL_CLOCK_MS;
  await readHostUsage();

  expect(
    "host-usage-cache-dedup-and-eviction",
    dedupedPastTtl && spawnCount === TWO_CALLS,
    { dedupedPastTtl, spawnCount },
  );
}

/** Builds a reusable in-memory `UsageSourceBackend` to avoid duplicating mock wiring. */
function createMockUsageBackend(options: {
  getHostStatus?: () => string;
  isHostMissing?: () => boolean;
  isManualRefreshEnabled?: () => Promise<boolean>;
  now?: () => number;
  cooldownMs?: number;
  readHostUsage: () => Promise<HostUsagePayload>;
}): UsageSourceBackend {
  const statusOf = options.getHostStatus ?? (() => CONNECTED_STATUS);
  return {
    pluginId: PROVIDER_ID,
    logWarn: () => {},
    listHosts: async () => [
      { id: HOST_ID, name: HOST_NAME, status: statusOf() },
    ],
    getHost: async () => {
      if (options.isHostMissing?.()) {
        throw new HttpStatusError(NOT_FOUND_ERROR_TEXT, HTTP_NOT_FOUND);
      }
      return { id: HOST_ID, name: HOST_NAME, status: statusOf() };
    },
    listProviders: async () => [
      {
        id: PROVIDER_ID,
        pluginId: PROVIDER_ID,
        displayName: PROVIDER_DISPLAY_NAME,
      },
    ],
    readHostUsage: () => options.readHostUsage(),
    isManualRefreshEnabled: options.isManualRefreshEnabled,
    now: options.now,
    cooldownMs: options.cooldownMs,
  };
}

/** Verifies disconnected and removed hosts return expected error states. */
async function verifyHostLifecycleErrors(
  source: UsageSource,
  id: string,
  setDisconnected: () => void,
  setMissing: () => void,
  expect: ExpectFn,
): Promise<void> {
  setDisconnected();
  const disconnected = await source.collect(id, true);
  setMissing();
  let removedError = "";
  try {
    await source.collect(id, true);
  } catch (error) {
    removedError = error instanceof Error ? error.message : String(error);
  }
  expect(
    "usage-source-disconnected-and-removed",
    disconnected.usage.status === "error" &&
      disconnected.usage.message === DISCONNECTED_HOST_MESSAGE &&
      removedError === REMOVED_RESOURCE_MESSAGE,
    { disconnected: disconnected.usage, removedError },
  );
}

/** Verifies passive reads never spawn or re-read settings on cache hits, and cooldown applies. */
async function runUsageSourceMappingScenario(expect: ExpectFn): Promise<void> {
  let hostStatus: string = CONNECTED_STATUS;
  let hostMissing = false;
  let clock: number = INITIAL_CLOCK_MS;
  let calls = 0;
  let settingsReads = 0;

  const source = new UsageSource(
    createMockUsageBackend({
      getHostStatus: () => hostStatus,
      isHostMissing: () => hostMissing,
      now: () => clock,
      cooldownMs: TEST_COOLDOWN_MS,
      isManualRefreshEnabled: async () => {
        settingsReads += 1;
        return true;
      },
      readHostUsage: async () => {
        calls += 1;
        return {
          status: "ok",
          accountEmail: null,
          planLabel: null,
          windows: [...BRIDGE_WINDOWS_FIXTURE],
        };
      },
    }),
  );

  const id = resourceId(HOST_ID);
  const listed = await source.listResources();
  const coldPassive = await source.collect(id, false);
  const callsAfterColdPassive = calls;

  const collected = await source.collect(id, true);
  clock += WITHIN_COOLDOWN_MS;
  const cachedWithinCooldown = await source.collect(id, true);
  const callsWithinCooldown = calls;

  clock += PAST_COOLDOWN_MS;
  const settingsReadsBeforePassiveHit = settingsReads;
  const cachedPassivePastTtl = await source.collect(id, false);
  const passiveHitSkippedSettings =
    settingsReads === settingsReadsBeforePassiveHit;
  const callsAfterPassivePastTtl = calls;

  const refreshedAfterCooldown = await source.collect(id, true);
  const mapped =
    collected.usage.status === "ok"
      ? collected.usage.windows.map(({ kind, label, model, usedPercent }) => ({
          kind,
          label,
          model,
          usedPercent,
        }))
      : [];

  expect(
    "usage-source-manual-only-and-cooldown",
    listed.resources.length === ONE_CALL &&
      coldPassive.usage.status === "error" &&
      callsAfterColdPassive === ZERO_CALLS &&
      callsWithinCooldown === ONE_CALL &&
      cachedWithinCooldown.observedAt === collected.observedAt &&
      passiveHitSkippedSettings &&
      callsAfterPassivePastTtl === ONE_CALL &&
      cachedPassivePastTtl.observedAt === collected.observedAt &&
      calls === TWO_CALLS &&
      refreshedAfterCooldown.observedAt === clock &&
      JSON.stringify(mapped) === JSON.stringify(EXPECTED_MAPPED_WINDOWS),
    {
      callsAfterColdPassive,
      callsWithinCooldown,
      passiveHitSkippedSettings,
      callsAfterPassivePastTtl,
      calls,
    },
  );

  await verifyHostLifecycleErrors(
    source,
    id,
    () => {
      hostStatus = DISCONNECTED_STATUS;
    },
    () => {
      hostMissing = true;
    },
    expect,
  );
}

/** Verifies failed refreshes retry without cooldown, concurrent reads coalesce, and disabled fails closed. */
async function runUsageSourceRefreshScenario(expect: ExpectFn): Promise<void> {
  let hostReads = 0;
  let releaseFirst = () => {};
  let manualEnabled = true;

  const source = new UsageSource(
    createMockUsageBackend({
      isManualRefreshEnabled: async () => manualEnabled,
      readHostUsage: async () => {
        hostReads += 1;
        if (hostReads === ONE_CALL) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { status: "not_installed" };
      },
    }),
  );

  const id = resourceId(HOST_ID);
  const firstRefresh = source.collect(id, true);
  const coalescedPassive = source.collect(id, false);
  setTimeout(() => releaseFirst(), UNGATE_DELAY_MS);
  const [firstOutcome, passiveOutcome] = await Promise.all([
    firstRefresh,
    coalescedPassive,
  ]);
  const immediateRetry = await source.collect(id, true);
  manualEnabled = false;
  const blockedRefresh = await source.collect(id, true);

  expect(
    "usage-source-refresh-retry-and-disabled-gate",
    hostReads === TWO_CALLS &&
      firstOutcome.usage.status === "not_installed" &&
      passiveOutcome.usage.status === "not_installed" &&
      immediateRetry.usage.status === "not_installed" &&
      blockedRefresh.usage.status === "error",
    {
      hostReads,
      firstStatus: firstOutcome.usage.status,
      retryStatus: immediateRetry.usage.status,
      blockedUsage: blockedRefresh.usage,
    },
  );
}

/** Executes all host-dialect and server-RPC contract smoke scenarios. */
export async function runRpcAndDialectSmokeScenarios(
  expect: ExpectFn,
): Promise<void> {
  await runDialectMaintenanceScenarios(expect);
  await runHostUsageCacheScenarios(expect);
  await runUsageSourceMappingScenario(expect);
  await runUsageSourceRefreshScenario(expect);
}
