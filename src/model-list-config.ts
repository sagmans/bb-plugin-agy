/**
 * Declarative Zod schemas and pure catalog helpers for ACP `configOptions`,
 * session options, reasoning metadata, and BB `AvailableModel` assembly with
 * zero subprocess or I/O dependencies.
 */

import type {
  AvailableModel,
  ModelReasoningEffort,
  ModelServiceTier,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  MODEL_LIST_MAX_OPTION_VALUES,
  MODEL_LIST_MAX_SESSION_OPTIONS,
  MODEL_OPTION_KEY,
} from "./constants.ts";
import {
  ensureDefaultGeminiModel,
  isAllowedGeminiModelId,
  type ModelListResult,
} from "./gemini-policy.ts";

const THOUGHT_LEVEL_CATEGORY = "thought_level" as const;
const FAST_OPTION_ID = "fast" as const;
const FAST_TRUE_VALUE = "true" as const;
const SELECT_OPTION_TYPE = "select" as const;
const BOOLEAN_OPTION_TYPE = "boolean" as const;
const KNOWN_DISCOVERY = "known" as const;
const UNKNOWN_DISCOVERY = "unknown" as const;
const DEFAULT_FALLBACK_EFFORT = "medium" as const;
const MISSING_OPTION_ID_MESSAGE =
  "ACP config option requires id or configId." as const;
const MISSING_GROUP_LABEL_MESSAGE =
  "ACP option group requires name, group, or groupId." as const;
const BRIDGE_MANAGED_CATEGORIES: ReadonlySet<string> = new Set([
  MODEL_OPTION_KEY,
  THOUGHT_LEVEL_CATEGORY,
]);

/** Session option shape attached to each discovered `AvailableModel`. */
export type SessionOptionEntry = NonNullable<
  AvailableModel["sessionOptions"]
>[number];

/** Per-model thinking-level and service-tier metadata derived from ACP config state. */
export interface ReasoningSupport {
  readonly reasoningDiscovery:
    | typeof KNOWN_DISCOVERY
    | typeof UNKNOWN_DISCOVERY;
  readonly supportedReasoningEfforts: ModelReasoningEffort[];
  readonly defaultReasoningEffort: string;
  readonly supportedServiceTiers: ModelServiceTier[];
}

/** Shared fallback reasoning metadata for unprobed or legacy ACP models. */
const UNKNOWN_REASONING_SUPPORT: ReasoningSupport = {
  reasoningDiscovery: UNKNOWN_DISCOVERY,
  supportedReasoningEfforts: [],
  defaultReasoningEffort: DEFAULT_FALLBACK_EFFORT,
  supportedServiceTiers: [],
};

const optionalNonEmptyString = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim() !== "" ? value : undefined,
  z.string().optional(),
);

const nonEmptyString = z.string().refine((value) => value.trim() !== "");

/** Drops `undefined` keys so optional schema fields stay clean without repeated spread branches. */
function compactMetadata(fields: {
  readonly description?: string;
  readonly category?: string;
  readonly group?: string;
}): {
  readonly description?: string;
  readonly category?: string;
  readonly group?: string;
} {
  const result: { description?: string; category?: string; group?: string } =
    {};
  if (fields.description !== undefined) {
    result.description = fields.description;
  }
  if (fields.category !== undefined) {
    result.category = fields.category;
  }
  if (fields.group !== undefined) {
    result.group = fields.group;
  }
  return result;
}

/** Builds one normalized `AvailableModel` entry from model metadata and reasoning support. */
function toAvailableModel(args: {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly isDefault: boolean;
  readonly support: ReasoningSupport;
}): AvailableModel {
  return {
    id: args.id,
    model: args.id,
    displayName: args.displayName,
    description: args.description,
    reasoningDiscovery: args.support.reasoningDiscovery,
    supportedReasoningEfforts: [...args.support.supportedReasoningEfforts],
    defaultReasoningEffort: args.support.defaultReasoningEffort,
    supportedServiceTiers: [...args.support.supportedServiceTiers],
    isDefault: args.isDefault,
  };
}

const parsedSelectChoiceSchema = z
  .object({
    value: nonEmptyString,
    name: optionalNonEmptyString,
    description: optionalNonEmptyString,
  })
  .passthrough()
  .transform((choice) => ({
    value: choice.value,
    name: choice.name ?? choice.value,
    ...compactMetadata({ description: choice.description }),
  }));

const selectGroupSchema = z
  .object({
    group: optionalNonEmptyString,
    groupId: optionalNonEmptyString,
    name: optionalNonEmptyString,
    options: z.array(z.unknown()),
  })
  .passthrough()
  .transform((entry, ctx) => {
    const groupName = entry.name ?? entry.group ?? entry.groupId;
    if (groupName === undefined) {
      ctx.addIssue({ code: "custom", message: MISSING_GROUP_LABEL_MESSAGE });
      return z.NEVER;
    }
    return { groupName, options: entry.options };
  });

const selectChoicesSchema = z.array(z.unknown()).transform((entries) => {
  const choices: Array<{
    readonly value: string;
    readonly name: string;
    readonly description?: string;
    readonly group?: string;
  }> = [];
  const pushChoice = (entry: unknown, group?: string): void => {
    const parsed = parsedSelectChoiceSchema.safeParse(entry);
    if (!parsed.success) {
      return;
    }
    choices.push({ ...parsed.data, ...compactMetadata({ group }) });
  };
  for (const entry of entries) {
    const group = selectGroupSchema.safeParse(entry);
    if (group.success) {
      for (const nested of group.data.options) {
        pushChoice(nested, group.data.groupName);
      }
      continue;
    }
    pushChoice(entry);
  }
  return choices;
});

/** Flattened select choice parsed from ACP `configOptions`. */
export type ParsedSelectChoice = z.infer<typeof selectChoicesSchema>[number];

const baseConfigOptionSchema = z
  .object({
    id: optionalNonEmptyString,
    configId: optionalNonEmptyString,
    name: optionalNonEmptyString,
    description: optionalNonEmptyString,
    category: optionalNonEmptyString,
  })
  .passthrough();

const rawBooleanOptionSchema = baseConfigOptionSchema.extend({
  type: z.literal(BOOLEAN_OPTION_TYPE),
  currentValue: z.boolean(),
});

const rawSelectOptionSchema = baseConfigOptionSchema.extend({
  type: z.literal(SELECT_OPTION_TYPE).optional(),
  currentValue: optionalNonEmptyString,
  options: selectChoicesSchema.optional(),
});

const parsedConfigOptionSchema = z
  .union([rawBooleanOptionSchema, rawSelectOptionSchema])
  .transform((option, ctx) => {
    const id = option.id ?? option.configId;
    if (id === undefined) {
      ctx.addIssue({ code: "custom", message: MISSING_OPTION_ID_MESSAGE });
      return z.NEVER;
    }
    const base = {
      id,
      name: option.name ?? id,
      ...compactMetadata(option),
    };
    if (option.type === BOOLEAN_OPTION_TYPE) {
      return {
        ...base,
        kind: BOOLEAN_OPTION_TYPE,
        currentValue: option.currentValue,
      };
    }
    return {
      ...base,
      kind: SELECT_OPTION_TYPE,
      ...(option.currentValue === undefined
        ? {}
        : { currentValue: option.currentValue }),
      options: option.options ?? [],
    };
  });

/** Discriminated union of supported ACP config options. */
export type ParsedConfigOption = z.infer<typeof parsedConfigOptionSchema>;

/** Parsed ACP select config option (`model`, `thought_level`, `mode`, `fast`, etc.). */
export type ParsedSelectConfigOption = Extract<
  ParsedConfigOption,
  { readonly kind: typeof SELECT_OPTION_TYPE }
>;

const configOptionsArraySchema = z.array(z.unknown()).transform((entries) => {
  const parsed: ParsedConfigOption[] = [];
  for (const entry of entries) {
    const option = parsedConfigOptionSchema.safeParse(entry);
    if (option.success) {
      parsed.push(option.data);
    }
  }
  return parsed;
});

const legacySessionModelEntrySchema = z
  .object({
    modelId: nonEmptyString,
    name: optionalNonEmptyString,
    description: optionalNonEmptyString,
  })
  .passthrough();

const legacySessionModelsSchema = z
  .object({
    currentModelId: optionalNonEmptyString,
    availableModels: z.array(z.unknown()).optional(),
  })
  .passthrough()
  .transform(({ currentModelId, availableModels }) => {
    const models: AvailableModel[] = [];
    for (const entry of availableModels ?? []) {
      const parsed = legacySessionModelEntrySchema.safeParse(entry);
      if (!parsed.success || !isAllowedGeminiModelId(parsed.data.modelId)) {
        continue;
      }
      const { modelId, name, description } = parsed.data;
      models.push(
        toAvailableModel({
          id: modelId,
          displayName: name ?? modelId,
          description: description ?? "",
          isDefault: modelId === currentModelId,
          support: UNKNOWN_REASONING_SUPPORT,
        }),
      );
    }
    return models;
  });

/** Schema for ACP `session/new` discovery payloads. */
export const acpSessionNewResponseSchema = z
  .object({
    sessionId: optionalNonEmptyString,
    configOptions: configOptionsArraySchema.optional(),
    models: z.unknown().optional(),
  })
  .passthrough();

/** Schema for ACP `session/set_config_option` response payloads. */
export const acpConfigStateResponseSchema = z
  .object({
    configOptions: configOptionsArraySchema.optional(),
  })
  .passthrough();

/** Finds the ACP `model` selector option by category first, then by id. */
export function findModelOption(
  options: readonly ParsedConfigOption[],
): ParsedSelectConfigOption | undefined {
  const selects = options.filter(
    (option): option is ParsedSelectConfigOption =>
      option.kind === SELECT_OPTION_TYPE,
  );
  return (
    selects.find((option) => option.category === MODEL_OPTION_KEY) ??
    selects.find((option) => option.id === MODEL_OPTION_KEY)
  );
}

/** Finds the ACP `thought_level` selector option if present. */
export function findThoughtLevelOption(
  options: readonly ParsedConfigOption[],
): ParsedSelectConfigOption | undefined {
  return options.find(
    (option): option is ParsedSelectConfigOption =>
      option.kind === SELECT_OPTION_TYPE &&
      option.category === THOUGHT_LEVEL_CATEGORY,
  );
}

/** Finds the ACP `fast` service-tier selector option if present. */
export function findFastOption(
  options: readonly ParsedConfigOption[],
): ParsedSelectConfigOption | undefined {
  return options.find(
    (option): option is ParsedSelectConfigOption =>
      option.kind === SELECT_OPTION_TYPE && option.id === FAST_OPTION_ID,
  );
}

/** Maps non-bridge-managed ACP config options (such as `mode`) onto BB's `sessionOptions` schema. */
export function extractSessionOptions(
  options: readonly ParsedConfigOption[],
): SessionOptionEntry[] {
  const result: SessionOptionEntry[] = [];
  for (const option of options) {
    const isManaged =
      option.id === MODEL_OPTION_KEY ||
      (option.category !== undefined &&
        BRIDGE_MANAGED_CATEGORIES.has(option.category)) ||
      (option.kind === SELECT_OPTION_TYPE && option.id === FAST_OPTION_ID);
    if (isManaged) {
      continue;
    }
    const base = {
      id: option.id,
      label: option.name,
      ...compactMetadata(option),
    };
    if (option.kind === BOOLEAN_OPTION_TYPE) {
      result.push({
        ...base,
        type: BOOLEAN_OPTION_TYPE,
        value: option.currentValue,
      });
    } else if (option.currentValue !== undefined) {
      result.push({
        ...base,
        type: SELECT_OPTION_TYPE,
        value: option.currentValue,
        values: option.options
          .slice(0, MODEL_LIST_MAX_OPTION_VALUES)
          .map((choice) => ({
            id: choice.value,
            label: choice.name,
            ...compactMetadata(choice),
          })),
      });
    }
    if (result.length >= MODEL_LIST_MAX_SESSION_OPTIONS) {
      break;
    }
  }
  return result;
}

/** Converts ACP `thought_level` and `fast` config options into BB reasoning/tier metadata. */
export function buildReasoningSupport(
  thoughtOption: ParsedSelectConfigOption | undefined,
  fastOption: ParsedSelectConfigOption | undefined,
): ReasoningSupport {
  const seen = new Set<string>();
  const supportedReasoningEfforts: ModelReasoningEffort[] = [];
  for (const choice of thoughtOption?.options ?? []) {
    if (seen.has(choice.value)) {
      continue;
    }
    seen.add(choice.value);
    supportedReasoningEfforts.push({
      reasoningEffort: choice.value,
      ...(choice.name !== choice.value ? { label: choice.name } : {}),
      description: choice.description ?? choice.name,
    });
  }
  const supportedServiceTiers: ModelServiceTier[] = fastOption?.options.some(
    (choice) => choice.value === FAST_TRUE_VALUE,
  )
    ? [{ id: FAST_OPTION_ID }]
    : [];
  const current = thoughtOption?.currentValue;
  const defaultReasoningEffort =
    supportedReasoningEfforts.length === 0
      ? DEFAULT_FALLBACK_EFFORT
      : current !== undefined && seen.has(current)
        ? current
        : (supportedReasoningEfforts[0]?.reasoningEffort ??
          DEFAULT_FALLBACK_EFFORT);
  return {
    reasoningDiscovery: KNOWN_DISCOVERY,
    supportedReasoningEfforts,
    defaultReasoningEffort,
    supportedServiceTiers,
  };
}

/** Builds `AvailableModel` entries for filtered Gemini choices using probed reasoning metadata. */
export function buildGeminiModelsFromOptions(
  geminiOptions: readonly ParsedSelectChoice[],
  currentModelId: string | undefined,
  supportByModel: ReadonlyMap<string, ReasoningSupport>,
): AvailableModel[] {
  return geminiOptions.map((choice) =>
    toAvailableModel({
      id: choice.value,
      displayName: choice.name,
      description: choice.description ?? "",
      isDefault: choice.value === currentModelId,
      support: supportByModel.get(choice.value) ?? UNKNOWN_REASONING_SUPPORT,
    }),
  );
}

/** Parses legacy `session/new` `models.availableModels` payloads, keeping only Gemini models. */
export function parseLegacySessionModels(raw: unknown): AvailableModel[] {
  const parsed = legacySessionModelsSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

/** Orders primary models and clears `isDefault` on `selectedOnlyModels`, matching BB SDK semantics. */
export function splitPrimaryModels(
  models: readonly AvailableModel[],
  primaryModels: readonly string[],
): ModelListResult {
  if (primaryModels.length === 0) {
    return { models: ensureDefaultGeminiModel(models), selectedOnlyModels: [] };
  }
  const primaryIds = new Set(primaryModels);
  const byId = new Map(models.map((model) => [model.id, model]));
  const primary = primaryModels.flatMap((id) => {
    const match = byId.get(id);
    return match === undefined ? [] : [match];
  });
  if (primary.length === 0) {
    return { models: ensureDefaultGeminiModel(models), selectedOnlyModels: [] };
  }
  const selectedOnlyModels = models
    .filter((model) => !primaryIds.has(model.id))
    .map((model) => (model.isDefault ? { ...model, isDefault: false } : model));
  return {
    models: ensureDefaultGeminiModel(primary),
    selectedOnlyModels,
  };
}

/** Builds the ordered Gemini-only probe list so blocked models never receive config switches. */
export function selectGeminiModelsToProbe(
  geminiOptions: readonly ParsedSelectChoice[],
  knownModels: ReadonlySet<string>,
  priorityIds: readonly string[],
  selectedModel: string | undefined,
): ParsedSelectChoice[] {
  const byValue = new Map(
    geminiOptions.map((choice) => [choice.value, choice]),
  );
  const queued = new Set<string>(knownModels);
  const toProbe: ParsedSelectChoice[] = [];
  const candidates =
    selectedModel === undefined ? priorityIds : [selectedModel];
  for (const id of candidates) {
    const choice = byValue.get(id);
    if (choice !== undefined && !queued.has(choice.value)) {
      toProbe.push(choice);
      queued.add(choice.value);
    }
  }
  if (selectedModel !== undefined) {
    return toProbe;
  }
  for (const choice of geminiOptions) {
    if (!queued.has(choice.value)) {
      toProbe.push(choice);
      queued.add(choice.value);
    }
  }
  return toProbe;
}
