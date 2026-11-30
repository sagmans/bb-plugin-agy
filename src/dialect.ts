/**
 * Contributes Antigravity-specific maintenance hooks (binary presence health
 * check and on-demand quota collection) to BB's generic ACP bridge while
 * keeping session execution on standard ACP wire semantics.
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
  GEMINI_MODEL_ID_PREFIX,
  LOG_PREFIX,
  THIRD_PARTY_MODEL_WARNING,
} from "./constants.ts";
import { readAgyUsage } from "./usage.ts";

const NOT_INSTALLED_MESSAGE =
  "Antigravity CLI (`agy`) is not installed on this machine." as const;

/** Non-ready probe outcomes that must fail closed to `"unknown"` in BB health checks. */
export type AgyAccountProbeStatus = "not_installed";

/**
 * Raised when `readAccount` cannot locate the `agy` executable so BB's
 * `getAcpProviderHealth` fails closed instead of reporting `"ready"`.
 */
export class AgyAccountProbeError extends Error {
  readonly status: AgyAccountProbeStatus;

  constructor(message: string, status: AgyAccountProbeStatus) {
    super(message);
    this.name = "AgyAccountProbeError";
    this.status = status;
  }
}

/** Dependencies injectable by smoke scenarios to verify race and failure paths. */
export interface AntigravityDialectDeps {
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
  readonly value: Promise<ProviderUsageResult>;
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
 * Appends a compliance warning to non-Gemini third-party models because Google
 * ACP documentation restricts them to JetBrains, Android Studio, Zed, and Xcode.
 */
function presentAntigravityModel(model: AvailableModel): AvailableModel {
  const normalizedId = model.id.trim().toLowerCase();
  const normalizedModel = model.model.trim().toLowerCase();
  if (
    normalizedId.startsWith(GEMINI_MODEL_ID_PREFIX) &&
    normalizedModel.startsWith(GEMINI_MODEL_ID_PREFIX)
  ) {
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

/**
 * Builds an isolated Antigravity ACP dialect whose `readAccount` verifies
 * executable presence without spawning `agy -p /usage`, while manual quota
 * refreshes still coalesce in-flight probes and enforce completion-time TTL.
 */
export function createAntigravityDialect(
  deps: AntigravityDialectDeps = {},
): AcpDialect {
  const resolveCommand = deps.resolveCommand ?? defaultResolveCommand;
  const readUsage = deps.readUsage ?? readAgyUsage;
  const getNow = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? BRIDGE_USAGE_CACHE_TTL_MS;

  let cached: UsageCacheEntry | null = null;

  const getCachedUsage = (): Promise<ProviderUsageResult> => {
    const timestamp = getNow();
    if (
      cached !== null &&
      (!cached.settled || timestamp - cached.at < cacheTtlMs)
    ) {
      return cached.value;
    }

    const probe = (async () => {
      const resolved = (await resolveCommand(AGY_COMMAND)) ?? AGY_COMMAND;
      return readUsage(resolved, process.env);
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

    probe.then((result) => {
      if (result.supported && result.usage.status === "ok") {
        entry.settled = true;
        entry.at = getNow();
        return;
      }
      evictIfCurrent();
    }, evictIfCurrent);
    return entry.value;
  };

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
          throw new AgyAccountProbeError(
            NOT_INSTALLED_MESSAGE,
            "not_installed",
          );
        }
        return { email: null };
      },
      readUsage: () => getCachedUsage(),
    },
  };
}

/** Shared host-daemon dialect registered by `host.ts`. */
export const antigravityDialect: AcpDialect = createAntigravityDialect();
