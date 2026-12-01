/**
 * Contributes Antigravity-specific ACP dialect hooks (binary-presence health
 * checks, `gemini-4-neon` `xhigh` default reasoning, and defense-in-depth
 * non-Gemini compliance warnings) alongside a private cached host quota reader
 * so BB core's generic `system/usage-limits` endpoint never spawns `agy -p /usage`.
 */

import {
  type AvailableModel,
  experimental_downloadedInstallerCommand,
  experimental_resolveExecutablePath,
  type ProviderUsageResult,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { AcpDialect } from "@get-bb/plugin-sdk/provider-bridge/acp";
import {
  ACP_DIALECT_ID,
  AGY_COMMAND,
  AGY_INSTALLER_URL,
  AGY_LOGIN_COMMAND,
  BRIDGE_USAGE_CACHE_TTL_MS,
  DEFAULT_GEMINI_MODEL_ID,
  LOG_PREFIX,
  PREFERRED_NEON_REASONING_EFFORT,
  THIRD_PARTY_MODEL_WARNING,
} from "./constants.ts";
import { isAllowedGeminiModelId } from "./provider-bridge.ts";
import { GENERIC_USAGE_FAILURE_MESSAGE, readAgyUsage } from "./usage.ts";
import type { HostUsagePayload } from "./usage-rpc-contract.ts";

const NOT_INSTALLED_MESSAGE =
  "Antigravity CLI (`agy`) is not installed on this machine." as const;

/**
 * Raised when `readAccount` cannot locate the `agy` executable so BB's
 * `getAcpProviderHealth` fails closed instead of reporting `"ready"`.
 */
export class AgyAccountProbeError extends Error {
  readonly status = "not_installed" as const;

  constructor(message: string) {
    super(message);
    this.name = "AgyAccountProbeError";
  }
}

/** Dependencies injectable by smoke scenarios to verify race and failure paths. */
export interface HostUsageReaderDeps {
  readonly resolveCommand?: (command: string) => Promise<string | null>;
  readonly readUsage?: (
    command: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<ProviderUsageResult>;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
}

interface UsageCacheEntry {
  at: number;
  settled: boolean;
  readonly value: Promise<HostUsagePayload>;
}

/** Falls back to null if SDK path inspection hits a permission error so health fails closed. */
async function defaultResolveCommand(command: string): Promise<string | null> {
  return experimental_resolveExecutablePath(command).catch((error: unknown) => {
    console.error(
      `${LOG_PREFIX} op=agy.resolve cmd=${command} ` +
        `cause=${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  });
}

/**
 * Prefers Extra High (`xhigh`) reasoning effort by default on `gemini-4-neon`
 * when supported, and appends a defense-in-depth compliance notice if a
 * non-Gemini model ever reaches `presentModel` outside the Gemini-only bridge.
 */
function presentAntigravityModel(model: AvailableModel): AvailableModel {
  if (isAllowedGeminiModelId(model.id) && isAllowedGeminiModelId(model.model)) {
    const isNeon = model.id.trim().toLowerCase() === DEFAULT_GEMINI_MODEL_ID;
    const supportsPreferredEffort = model.supportedReasoningEfforts.some(
      (effort) => effort.reasoningEffort === PREFERRED_NEON_REASONING_EFFORT,
    );
    if (isNeon && supportsPreferredEffort) {
      return {
        ...model,
        defaultReasoningEffort: PREFERRED_NEON_REASONING_EFFORT,
      };
    }
    return model;
  }
  const existing = model.description.trim();
  if (existing.includes(THIRD_PARTY_MODEL_WARNING)) {
    return model;
  }
  return {
    ...model,
    description:
      existing === ""
        ? THIRD_PARTY_MODEL_WARNING
        : `${existing} ${THIRD_PARTY_MODEL_WARNING}`,
  };
}

/** Normalizes `ProviderUsageResult` onto the private host RPC wire payload. */
function toHostUsagePayload(result: ProviderUsageResult): HostUsagePayload {
  if (!result.supported) {
    return {
      status: "error",
      accountEmail: null,
      planLabel: null,
      message: GENERIC_USAGE_FAILURE_MESSAGE,
    };
  }
  const { usage } = result;
  switch (usage.status) {
    case "ok":
      return {
        status: "ok",
        accountEmail: usage.accountEmail ?? null,
        planLabel: usage.planLabel ?? null,
        windows: usage.windows.map(({ label, usedPercent, resetsAt }) => ({
          label,
          usedPercent,
          resetsAt,
        })),
      };
    case "not_installed":
    case "unauthenticated":
    case "expired":
      return { status: usage.status };
    case "error":
      return {
        status: "error",
        accountEmail: usage.accountEmail ?? null,
        planLabel: usage.planLabel ?? null,
        message: usage.message,
      };
  }
}

/**
 * Builds an isolated host quota reader for the private plugin host RPC with
 * unsettled-probe coalescing, failed-probe eviction, and completion-time TTL.
 */
export function createHostUsageReader(
  deps: HostUsageReaderDeps = {},
): () => Promise<HostUsagePayload> {
  const resolveCommand = deps.resolveCommand ?? defaultResolveCommand;
  const readUsage = deps.readUsage ?? readAgyUsage;
  const getNow = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? BRIDGE_USAGE_CACHE_TTL_MS;

  let cached: UsageCacheEntry | null = null;

  return (): Promise<HostUsagePayload> => {
    const timestamp = getNow();
    if (
      cached !== null &&
      (!cached.settled || timestamp - cached.at < cacheTtlMs)
    ) {
      return cached.value;
    }

    const probe = (async () => {
      const resolved = (await resolveCommand(AGY_COMMAND)) ?? AGY_COMMAND;
      return toHostUsagePayload(await readUsage(resolved, process.env));
    })();
    const entry: UsageCacheEntry = {
      at: timestamp,
      settled: false,
      value: probe,
    };
    cached = entry;

    const evictIfCurrent = () => {
      entry.settled = true;
      if (cached === entry) {
        cached = null;
      }
    };

    probe.then((payload) => {
      if (payload.status === "ok") {
        entry.settled = true;
        entry.at = getNow();
        return;
      }
      evictIfCurrent();
    }, evictIfCurrent);
    return entry.value;
  };
}

/**
 * Builds an isolated Antigravity ACP dialect whose `readAccount` verifies
 * executable presence without spawning `agy -p /usage` and whose bridge
 * `readUsage` returns `{ supported: false }` so generic `system/usage-limits`
 * calls cannot bypass `UsageSource`'s manual-refresh and cooldown gates.
 */
export function createAntigravityDialect(
  deps: Pick<HostUsageReaderDeps, "resolveCommand"> = {},
): AcpDialect {
  const resolveCommand = deps.resolveCommand ?? defaultResolveCommand;

  return {
    id: ACP_DIALECT_ID,
    presentModel: presentAntigravityModel,
    maintenance: {
      loginCommand: AGY_LOGIN_COMMAND,
      // Required by AcpMaintenanceDialect's interface; `server.ts` keeps
      // `maintenance.installation: false` so BB never runs remote shell scripts.
      installer: () =>
        experimental_downloadedInstallerCommand(AGY_INSTALLER_URL),
      // Check CLI presence without spawning `agy -p /usage`; interactive `agy acp`
      // sessions surface exact authentication errors if credentials expire.
      readAccount: async () => {
        const resolved = await resolveCommand(AGY_COMMAND);
        if (resolved === null) {
          throw new AgyAccountProbeError(NOT_INSTALLED_MESSAGE);
        }
        return { email: null };
      },
      // Manual quota reads run exclusively through the plugin's private host RPC
      // after `UsageSource` validates refresh, settings, and cooldown guards.
      readUsage: async () => ({ supported: false }),
    },
  };
}

/** Shared host-daemon dialect registered by `host.ts`. */
export const antigravityDialect: AcpDialect = createAntigravityDialect();

/** Shared private host quota reader registered by `host.ts`. */
export const readHostAgyUsage: () => Promise<HostUsagePayload> =
  createHostUsageReader();
