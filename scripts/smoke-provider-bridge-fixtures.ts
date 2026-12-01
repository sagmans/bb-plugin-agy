/**
 * Shared test constants and injectable discovery fixtures used by
 * `smoke-provider-bridge.ts` to verify Gemini-only probing, per-key coalescing,
 * non-empty caching, shutdown draining, and `authRequired` recovery offline.
 */

import { fileURLToPath } from "node:url";
import { BRIDGE_JSON_RPC_ERRORS } from "@get-bb/plugin-sdk/provider-bridge";
import {
  type AcpDiscoveryClient,
  AcpJsonRpcError,
} from "../src/acp-discovery-client.ts";
import { DEFAULT_GEMINI_MODEL_ID } from "../src/constants.ts";
import { antigravityDialect } from "../src/dialect.ts";
import { createGeminiModelDiscovery } from "../src/model-list.ts";

export const GEMINI_CARBON_ID = "gemini-4-carbon" as const;
export const GEMINI_ORCHESTRATOR_ID = "gemini-pro-orchestrator-neon" as const;
export const CLAUDE_OPUS_ID = "claude-opus-5-5" as const;
export const GPT_OSS_ID = "gpt-oss-120b-medium" as const;
export const MOCK_ACP_SERVER_PATH = fileURLToPath(
  new URL("./mock-acp-discovery-server.ts", import.meta.url),
);

const EMPTY_CATALOG_SPAWN_INDEX = 3 as const;
const AUTH_FAILURE_SPAWN_INDEX = 4 as const;
const AUTH_ERROR_DATA_DETAILS = "Authentication required for account" as const;

/** Builds an injectable discovery fixture tracking spawns, probed models, empty skips, and auth errors. */
export function createMockDiscoveryFixture() {
  let spawnCount = 0;
  let nowMs = 1_000;
  const probedModels: string[] = [];

  const discovery = createGeminiModelDiscovery({
    now: () => nowMs,
    resolveCwd: async (requested) => requested ?? "/tmp",
    presentModel: antigravityDialect.presentModel,
    spawnClient: (): AcpDiscoveryClient => {
      spawnCount += 1;
      const run = spawnCount;
      return {
        request: async (method, params) => {
          if (method === "initialize") {
            if (run === AUTH_FAILURE_SPAWN_INDEX) {
              throw new AcpJsonRpcError(
                BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
                "Request failed",
                { details: AUTH_ERROR_DATA_DETAILS },
              );
            }
            return { protocolVersion: 1 };
          }
          if (method === "session/new") {
            if (run === EMPTY_CATALOG_SPAWN_INDEX) {
              return { sessionId: `sess-${run}`, configOptions: [] };
            }
            return {
              sessionId: `sess-${run}`,
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  type: "select",
                  currentValue: CLAUDE_OPUS_ID,
                  options: [
                    { value: CLAUDE_OPUS_ID, name: "Claude Opus 5.5" },
                    { value: DEFAULT_GEMINI_MODEL_ID, name: "Gemini 4 Neon" },
                    { value: GEMINI_CARBON_ID, name: "Gemini 4 Carbon" },
                  ],
                },
              ],
            };
          }
          const value = String(params.value);
          probedModels.push(value);
          return {
            configOptions: [
              {
                id: "model",
                category: "model",
                type: "select",
                currentValue: value,
                options: [{ value, name: value }],
              },
              {
                id: "thought_level",
                category: "thought_level",
                type: "select",
                currentValue: "high",
                options: [
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "Extra" },
                ],
              },
            ],
          };
        },
        stop: async () => {},
      };
    },
  });

  return {
    discovery,
    probedModels,
    getSpawnCount: () => spawnCount,
    advanceClock: (deltaMs: number) => {
      nowMs += deltaMs;
    },
  };
}
