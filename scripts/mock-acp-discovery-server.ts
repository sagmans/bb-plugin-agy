/**
 * Standalone mock ACP stdio server launched by `smoke-provider-bridge.ts` to
 * exercise real subprocess JSON-RPC discovery, Gemini-only filtering, and
 * `session/set_config_option` logging under `tsc`, Biome, and `lizard` gates.
 */

import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { isRecord } from "@get-bb/plugin-sdk/provider-bridge";

const JSON_RPC_VERSION = "2.0" as const;
const UTF8_ENCODING = "utf8" as const;
const NEWLINE = "\n" as const;
const PROBE_LOG_ENV_KEY = "SMOKE_PROBE_LOG" as const;
const PROTOCOL_VERSION = 1 as const;
const SESSION_ID = "smoke-sess-1" as const;
const NEON_ID = "gemini-4-neon" as const;
const CARBON_ID = "gemini-4-carbon" as const;
const ORCHESTRATOR_ID = "gemini-pro-orchestrator-neon" as const;
const CLAUDE_OPUS_ID = "claude-opus-5-5" as const;
const CLAUDE_SONNET_ID = "claude-sonnet-5-5" as const;
const GPT_OSS_ID = "gpt-oss-120b-medium" as const;

const MODEL_CHOICES = [
  { value: CLAUDE_OPUS_ID, name: "Claude Opus 5.5" },
  { value: NEON_ID, name: "Gemini 4 Neon" },
  { value: CARBON_ID, name: "Gemini 4 Carbon" },
  { value: ORCHESTRATOR_ID, name: "Orchestrator (Neon)" },
  { value: CLAUDE_SONNET_ID, name: "Claude Sonnet 5.5" },
  { value: GPT_OSS_ID, name: "GPT OSS 120B" },
] as const;

const MODE_OPTION = {
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default" },
    { value: "auto", name: "Auto" },
  ],
} as const;

const BASE_THOUGHT_LEVELS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
] as const;

const THOUGHT_LEVELS_BY_MODEL: Readonly<
  Record<string, readonly { readonly value: string; readonly name: string }[]>
> = {
  [NEON_ID]: [...BASE_THOUGHT_LEVELS, { value: "xhigh", name: "Extra" }],
  [CARBON_ID]: BASE_THOUGHT_LEVELS,
};

/** Returns per-model thinking options matching Antigravity's live Gemini capabilities. */
function thoughtOptionFor(modelId: string) {
  const options = THOUGHT_LEVELS_BY_MODEL[modelId];
  if (options === undefined) {
    return null;
  }
  return {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options,
  };
}

/** Builds an ACP `configOptions` snapshot for the active session model. */
function configFor(currentModel: string) {
  const thought = thoughtOptionFor(currentModel);
  const options: Record<string, unknown>[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: MODEL_CHOICES,
    },
    MODE_OPTION,
  ];
  if (thought !== null) {
    options.push(thought);
  }
  return options;
}

/** Writes one JSON-RPC 2.0 response frame to stdout. */
function writeResponse(id: unknown, result: unknown): void {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: JSON_RPC_VERSION, id, result })}${NEWLINE}`,
  );
}

const probeLogPath = process.env[PROBE_LOG_ENV_KEY];
const probedModels: string[] = [];
const lineReader = createInterface({ input: process.stdin });

lineReader.on("line", (line) => {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(msg) || typeof msg.method !== "string") {
    return;
  }
  if (msg.method === "initialize") {
    writeResponse(msg.id, { protocolVersion: PROTOCOL_VERSION });
  } else if (msg.method === "session/new") {
    writeResponse(msg.id, {
      sessionId: SESSION_ID,
      configOptions: configFor(CLAUDE_OPUS_ID),
    });
  } else if (msg.method === "session/set_config_option") {
    const value =
      isRecord(msg.params) && typeof msg.params.value === "string"
        ? msg.params.value
        : "";
    probedModels.push(value);
    if (probeLogPath !== undefined && probeLogPath !== "") {
      writeFileSync(probeLogPath, JSON.stringify(probedModels), UTF8_ENCODING);
    }
    writeResponse(msg.id, { configOptions: configFor(value) });
  }
});
