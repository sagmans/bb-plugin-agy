/**
 * Serves BB's discoverable `provider-usage.v1` RPC handlers for Antigravity
 * with manual-only quota collection over the plugin's private host RPC so
 * passive UI loads, background timers, and generic `system/usage-limits`
 * callers never spawn `agy -p /usage`.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  HOST_USAGE_RPC_TIMEOUT_MS,
  HTTP_NOT_FOUND,
  MANUAL_USAGE_COOLDOWN_MS,
  PROVIDER_ID,
} from "./constants.ts";
import type { PluginSettingsHandle } from "./settings.ts";
import {
  COLLECTION_FAILED_MESSAGE,
  DISCONNECTED_HOST_MESSAGE,
  GET_METHOD,
  HOST_READ_USAGE_METHOD,
  type HostUsagePayload,
  hostUsageContract,
  LIST_METHOD,
  MANUAL_REFRESH_DISABLED_MESSAGE,
  MANUAL_REFRESH_REQUIRED_MESSAGE,
  REMOVED_RESOURCE_MESSAGE,
  type ResourceUsage,
  resourceId,
  resourceIdSchema,
  toResourceUsage,
  USAGE_RPC_DESCRIPTION,
  unavailable,
  usageSourceContract,
} from "./usage-rpc-contract.ts";

const COLLECT_OPERATION = "provider-usage.collect" as const;
const DISCONNECTED_HOST_STATUS = "disconnected" as const;
const HOST_SCOPE_KIND = "host" as const;

/** Narrow host summary required by `UsageSource` so smoke scenarios need no full SDK stub. */
export interface UsageHostSummary {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

/** Narrow provider summary required to filter this plugin's own provider row. */
export interface UsageProviderSummary {
  readonly id: string;
  readonly pluginId?: string | null;
  readonly displayName: string;
}

/** Minimal SDK surface consumed by `UsageSource` for decoupled verification. */
export interface UsageSourceBackend {
  readonly pluginId: string;
  readonly logWarn: (message: string) => void;
  readonly listHosts: () => Promise<readonly UsageHostSummary[]>;
  readonly getHost: (args: { hostId: string }) => Promise<UsageHostSummary>;
  readonly listProviders: (args: {
    hostId: string;
  }) => Promise<readonly UsageProviderSummary[]>;
  readonly readHostUsage: (args: {
    hostId: string;
  }) => Promise<HostUsagePayload>;
  readonly isManualRefreshEnabled?: () => Promise<boolean>;
  readonly now?: () => number;
  readonly cooldownMs?: number;
}

/** Prevents rapid repeated manual refreshes from spamming Google's usage RPCs. */
function isWithinCooldown(
  previous: ResourceUsage | undefined,
  now: number,
  cooldownMs: number,
): previous is ResourceUsage {
  return (
    previous?.usage.status === "ok" &&
    previous.observedAt !== null &&
    now - previous.observedAt < cooldownMs
  );
}

/**
 * Holds per-host usage cache and in-flight manual-refresh coalescing state;
 * exported so smoke scenarios verify passive suppression, cooldowns, and mapping.
 */
export class UsageSource {
  private readonly lastObserved = new Map<string, ResourceUsage>();
  private readonly inFlightRefresh = new Map<string, Promise<ResourceUsage>>();
  private readonly backend: UsageSourceBackend;
  private readonly getNow: () => number;
  private readonly cooldownMs: number;
  private readonly isManualRefreshEnabled: () => Promise<boolean>;

  // Explicit field assignment keeps Node native type stripping compatible.
  constructor(backend: UsageSourceBackend) {
    this.backend = backend;
    this.getNow = backend.now ?? Date.now;
    this.cooldownMs = backend.cooldownMs ?? MANUAL_USAGE_COOLDOWN_MS;
    this.isManualRefreshEnabled =
      backend.isManualRefreshEnabled ?? (async () => true);
  }

  /** Prevents colliding with a same-id provider contributed by another plugin. */
  private isOwnProvider = (provider: UsageProviderSummary): boolean =>
    provider.id === PROVIDER_ID && provider.pluginId === this.backend.pluginId;

  /** Evicts cached state for removed hosts so disconnected cards do not leak memory. */
  async listResources() {
    const hosts = await this.backend.listHosts();
    const perHost = await Promise.all(
      hosts.map(async (host) => {
        const providers = await this.backend.listProviders({ hostId: host.id });
        return providers.filter(this.isOwnProvider).map((provider) => {
          const id = resourceId(host.id);
          return {
            accountKey: this.lastObserved.get(id)?.accountKey ?? null,
            id,
            providerId: provider.id,
            label: provider.displayName,
            scope: {
              kind: HOST_SCOPE_KIND,
              hostId: host.id,
              hostName: host.name,
            },
          };
        });
      }),
    );
    const resources = perHost.flat();
    const liveIds = new Set(resources.map((resource) => resource.id));
    for (const cachedId of this.lastObserved.keys()) {
      if (!liveIds.has(cachedId)) {
        this.lastObserved.delete(cachedId);
      }
    }
    return { resources };
  }

  /**
   * Coalesces concurrent UI reads against any active manual refresh while
   * keeping passive reads (`refresh: false`) strictly read-only.
   */
  collect(id: string, refresh: boolean): Promise<ResourceUsage> {
    const activeRefresh = this.inFlightRefresh.get(id);
    if (activeRefresh !== undefined) {
      return activeRefresh;
    }
    if (!refresh) {
      return this.loadPassive(id);
    }
    const promise = this.loadRefresh(id).finally(() => {
      this.inFlightRefresh.delete(id);
    });
    this.inFlightRefresh.set(id, promise);
    return promise;
  }

  /**
   * Fails with "resource removed" when the host or this provider is gone, so
   * bb drops the card instead of showing a stale one.
   */
  private async assertResourceExists(hostId: string): Promise<boolean> {
    const host = await this.backend
      .getHost({ hostId })
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          "status" in error &&
          error.status === HTTP_NOT_FOUND
        ) {
          throw new Error(REMOVED_RESOURCE_MESSAGE, { cause: error });
        }
        throw error;
      });
    if (host.status === DISCONNECTED_HOST_STATUS) {
      return false;
    }
    const providers = await this.backend.listProviders({ hostId });
    if (!providers.some(this.isOwnProvider)) {
      throw new Error(REMOVED_RESOURCE_MESSAGE);
    }
    return true;
  }

  /** Parses the resource id, checks host/provider liveness, and returns cached state. */
  private async resolveHostContext(id: string): Promise<{
    readonly hostId: string;
    readonly previous: ResourceUsage | undefined;
    readonly connected: boolean;
  }> {
    const [hostId] = resourceIdSchema.parse(JSON.parse(id));
    const previous = this.lastObserved.get(id);
    const connected = await this.assertResourceExists(hostId);
    return { hostId, previous, connected };
  }

  /** Serves passive reads without ever spawning `agy -p /usage` or querying settings on cache hits. */
  private async loadPassive(id: string): Promise<ResourceUsage> {
    const { previous, connected } = await this.resolveHostContext(id);
    if (!connected) {
      return unavailable(DISCONNECTED_HOST_MESSAGE, previous);
    }
    if (previous !== undefined) {
      return previous;
    }
    const manualEnabled = await this.isManualRefreshEnabled();
    return unavailable(
      manualEnabled
        ? MANUAL_REFRESH_REQUIRED_MESSAGE
        : MANUAL_REFRESH_DISABLED_MESSAGE,
      undefined,
    );
  }

  /** Runs an explicit manual refresh only when enabled and outside the success cooldown. */
  private async loadRefresh(id: string): Promise<ResourceUsage> {
    const startedAt = this.getNow();
    const { hostId, previous, connected } = await this.resolveHostContext(id);
    if (!connected) {
      return unavailable(DISCONNECTED_HOST_MESSAGE, previous);
    }
    if (!(await this.isManualRefreshEnabled())) {
      return unavailable(MANUAL_REFRESH_DISABLED_MESSAGE, previous);
    }
    if (isWithinCooldown(previous, startedAt, this.cooldownMs)) {
      return previous;
    }

    try {
      const raw = await this.backend.readHostUsage({ hostId });
      const result = toResourceUsage(raw, previous, this.getNow());
      this.lastObserved.set(id, result);
      return result;
    } catch (error) {
      const elapsedMs = this.getNow() - startedAt;
      this.backend.logWarn(
        `op=${COLLECT_OPERATION} hostId=${hostId} providerId=${PROVIDER_ID} ` +
          `elapsedMs=${elapsedMs} ` +
          `cause=${error instanceof Error ? error.message : String(error)}`,
      );
      return unavailable(COLLECTION_FAILED_MESSAGE, previous);
    }
  }
}

/**
 * Registers the `provider-usage.v1` RPC source backed by the plugin's private
 * host RPC so only explicit manual refreshes can spawn `agy -p /usage`.
 */
export function registerUsageSource(
  bb: BbPluginApi,
  settings: PluginSettingsHandle,
): void {
  const hostClient = bb.hosts.experimental_client({
    contract: hostUsageContract,
  });
  const source = new UsageSource({
    pluginId: bb.pluginId,
    logWarn: (message) => bb.log.warn(message),
    listHosts: () => bb.sdk.hosts.list(),
    getHost: (args) => bb.sdk.hosts.get(args),
    listProviders: (args) => bb.sdk.providers.list(args),
    readHostUsage: ({ hostId }) =>
      hostClient.call(
        HOST_READ_USAGE_METHOD,
        {},
        { hostId, timeoutMs: HOST_USAGE_RPC_TIMEOUT_MS },
      ),
    isManualRefreshEnabled: async () =>
      (await settings.get()).manualUsageRefreshEnabled === true,
  });
  bb.rpc.register(
    usageSourceContract,
    {
      [LIST_METHOD]: () => source.listResources(),
      [GET_METHOD]: ({ resourceId: id, refresh }) =>
        source.collect(id, refresh),
    },
    {
      experimental_discoverable: true,
      experimental_description: USAGE_RPC_DESCRIPTION,
    },
  );
}
