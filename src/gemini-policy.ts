/**
 * Strict first-party Gemini model allowlist, JSON-RPC identifier guards,
 * catalog default promotion, and declarative Zod validation extending BB SDK's
 * `modelListParamsSchema` for `model/list` requests.
 */

import {
  type AvailableModel,
  hostDaemonAcpLaunchSpecSchema,
  modelListParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  AGY_ACP_ARGS,
  AGY_COMMAND,
  DEFAULT_GEMINI_MODEL_ID,
  GEMINI_MODEL_ID_PREFIX,
} from "./constants.ts";

const nonEmptyIdSchema = z.string().min(1);

const modelListProviderOptionsSchema = z
  .object({
    acpLaunchSpec: hostDaemonAcpLaunchSpecSchema.optional(),
    reasoningProbePriorityModelIds: z.array(nonEmptyIdSchema).optional(),
    primaryModels: z.array(nonEmptyIdSchema).optional(),
  })
  .passthrough();

const modelListRequestParamsSchema = modelListParamsSchema.extend({
  providerOptions: modelListProviderOptionsSchema.optional(),
});

/** Valid JSON-RPC 2.0 request/response identifier. */
export type JsonRpcId = string | number;

/** Validated `model/list` inputs normalized for ACP discovery and cache keying. */
export interface ParsedDiscoveryRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly launchEnv: Readonly<Record<string, string>>;
  readonly requestedCwd?: string;
  readonly priorityIds: readonly string[];
  readonly primaryModels: readonly string[];
  readonly selectedModel?: string;
}

/** Normalized `model/list` payload returned to BB's host daemon. */
export interface ModelListResult {
  readonly models: AvailableModel[];
  readonly selectedOnlyModels: AvailableModel[];
}

/** Narrowing helper for valid JSON-RPC 2.0 request/response identifiers. */
export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    (typeof value === "string" && value !== "") ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** Strict allowlist matching only first-party `gemini-*` model identifiers. */
export function isAllowedGeminiModelId(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(GEMINI_MODEL_ID_PREFIX);
}

/** Keeps only catalog entries whose `id` and `model` both satisfy the Gemini allowlist. */
export function filterGeminiModelEntries(
  entries: readonly AvailableModel[],
): AvailableModel[] {
  return entries.filter(
    (entry) =>
      isAllowedGeminiModelId(entry.id) && isAllowedGeminiModelId(entry.model),
  );
}

/** Guarantees a remaining Gemini model carries `isDefault: true` if a filtered entry held it. */
export function ensureDefaultGeminiModel(
  models: readonly AvailableModel[],
): AvailableModel[] {
  if (models.length === 0 || models.some((model) => model.isDefault)) {
    return [...models];
  }
  const preferredIndex = models.findIndex(
    (model) => model.id.trim().toLowerCase() === DEFAULT_GEMINI_MODEL_ID,
  );
  const targetIndex = preferredIndex >= 0 ? preferredIndex : 0;
  return models.map((model, index) =>
    index === targetIndex ? { ...model, isDefault: true } : model,
  );
}

/** Normalizes optional `selectedModel` strings so blocked ids redirect to `gemini-4-neon`. */
function normalizeSelectedModel(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  return isAllowedGeminiModelId(trimmed) ? trimmed : DEFAULT_GEMINI_MODEL_ID;
}

/** Validates and normalizes `model/list` params, matching BB SDK `launchSpec.cwd ?? cwd` precedence. */
export function parseModelListRequest(
  rawParams: unknown,
): ParsedDiscoveryRequest | null {
  const parsed = modelListRequestParamsSchema.safeParse(rawParams ?? {});
  if (!parsed.success) {
    return null;
  }
  const { cwd, envVars, selectedModel, providerOptions } = parsed.data;
  const launchSpec = providerOptions?.acpLaunchSpec;
  const rawPriorities = (
    providerOptions?.reasoningProbePriorityModelIds ?? []
  ).filter(isAllowedGeminiModelId);
  return {
    command: launchSpec?.command ?? AGY_COMMAND,
    args: launchSpec ? [...launchSpec.args] : [...AGY_ACP_ARGS],
    launchEnv: { ...(launchSpec?.env ?? {}), ...(envVars ?? {}) },
    requestedCwd: launchSpec?.cwd ?? cwd,
    priorityIds:
      rawPriorities.length > 0 ? rawPriorities : [DEFAULT_GEMINI_MODEL_ID],
    primaryModels: (providerOptions?.primaryModels ?? []).filter(
      isAllowedGeminiModelId,
    ),
    selectedModel: normalizeSelectedModel(selectedModel),
  };
}
