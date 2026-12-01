/**
 * Wraps BB's ACP provider bridge with strict Gemini-only model enforcement,
 * registers the Antigravity dialect (`gemini-4-neon` `xhigh` default and
 * non-spawning health checks), and exposes a private host RPC for manual-only
 * quota reads so `system/usage-limits` callers cannot bypass `UsageSource`.
 */

import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  experimental_acpProviderBridge,
  experimental_registerAcpDialect,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { antigravityDialect, readHostAgyUsage } from "./src/dialect.ts";
import { createGeminiOnlyProviderBridge } from "./src/provider-bridge.ts";
import {
  HOST_READ_USAGE_METHOD,
  hostUsageContract,
} from "./src/usage-rpc-contract.ts";

experimental_registerAcpDialect(antigravityDialect);

export const experimental_providerBridge = createGeminiOnlyProviderBridge(
  experimental_acpProviderBridge,
);

export default experimental_defineHostEntry({
  contract: hostUsageContract,
  handlers: {
    [HOST_READ_USAGE_METHOD]: () => readHostAgyUsage(),
  },
});
