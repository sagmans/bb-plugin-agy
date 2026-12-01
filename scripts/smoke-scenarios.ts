/**
 * Aggregates dialect/RPC, model compliance, idle auto-compaction, manifest id,
 * and SVG-to-spec parity checks so `npm run smoke` verifies cross-bundle
 * invariants offline.
 */

import { readFile } from "node:fs/promises";
import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  DECLARED_PLUGIN_ICON_NAME,
  ICON_NAME,
  PREFERRED_NEON_REASONING_EFFORT,
  PROVIDER_ID,
} from "../src/constants.ts";
import { antigravityDialect } from "../src/dialect.ts";
import {
  COMMUNITY_ICON_ACCENT_FILL,
  COMMUNITY_ICON_CHEVRON_PATH,
  COMMUNITY_ICON_DIAMOND_PATH,
  COMMUNITY_ICON_PRIMARY_FILL,
  COMMUNITY_ICON_VIEWBOX,
} from "../src/icon-spec.ts";
import { runAutoCompactSmokeScenarios } from "./smoke-auto-compact.ts";
import { runProviderBridgeSmokeScenarios } from "./smoke-provider-bridge.ts";
import {
  type ExpectFn,
  runRpcAndDialectSmokeScenarios,
} from "./smoke-rpc-scenarios.ts";

const PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);
const MASK_SVG_URL = new URL("../icons/antigravity.svg", import.meta.url);
const LOGO_SVG_URL = new URL("../icons/antigravity-logo.svg", import.meta.url);
const UTF8_ENCODING = "utf8" as const;
const PACKAGE_NAME_PREFIX = "bb-plugin-" as const;
const GEMINI_MODEL_ID = "gemini-4-neon" as const;
const CLAUDE_MODEL_ID = "claude-opus-5-5" as const;
const GPT_MODEL_ID = "gpt-oss-120b-medium" as const;
const EXISTING_MODEL_DESCRIPTION = "Open-weights reasoning model." as const;
const RESTRICTED_CLIENTS_SNIPPET = "JetBrains" as const;

const manifestSchema = z.object({
  name: z.string(),
  bb: z.object({
    experimental_providers: z.array(z.object({ id: z.string() })),
    branding: z.object({
      experimental_icons: z.record(z.string(), z.string()),
    }),
  }),
});

/** Verifies manifest identifiers and SVG geometry/color parity with `src/icon-spec.ts`. */
async function runManifestAndSvgParity(expect: ExpectFn): Promise<void> {
  const [manifestRaw, maskSvg, logoSvg] = await Promise.all([
    readFile(PACKAGE_JSON_URL, UTF8_ENCODING),
    readFile(MASK_SVG_URL, UTF8_ENCODING),
    readFile(LOGO_SVG_URL, UTF8_ENCODING),
  ]);
  const manifest = manifestSchema.parse(JSON.parse(manifestRaw));

  expect(
    "manifest-ids",
    manifest.name === `${PACKAGE_NAME_PREFIX}${PROVIDER_ID}` &&
      DECLARED_PLUGIN_ICON_NAME === `${PROVIDER_ID}/${ICON_NAME}` &&
      manifest.bb.experimental_providers.some((p) => p.id === PROVIDER_ID) &&
      ICON_NAME in manifest.bb.branding.experimental_icons,
    {
      name: manifest.name,
      declaredIcon: DECLARED_PLUGIN_ICON_NAME,
      providers: manifest.bb.experimental_providers.map((p) => p.id),
      icons: Object.keys(manifest.bb.branding.experimental_icons),
    },
  );

  const svgAligned =
    maskSvg.includes(`viewBox="${COMMUNITY_ICON_VIEWBOX}"`) &&
    maskSvg.includes(COMMUNITY_ICON_CHEVRON_PATH) &&
    maskSvg.includes(COMMUNITY_ICON_DIAMOND_PATH) &&
    logoSvg.includes(`viewBox="${COMMUNITY_ICON_VIEWBOX}"`) &&
    logoSvg.includes(COMMUNITY_ICON_CHEVRON_PATH) &&
    logoSvg.includes(COMMUNITY_ICON_DIAMOND_PATH) &&
    logoSvg.includes(COMMUNITY_ICON_PRIMARY_FILL) &&
    logoSvg.includes(COMMUNITY_ICON_ACCENT_FILL) &&
    !logoSvg.includes("radialGradient");

  expect("svg-spec-parity", svgAligned, {
    viewBox: COMMUNITY_ICON_VIEWBOX,
    primaryFill: COMMUNITY_ICON_PRIMARY_FILL,
    accentFill: COMMUNITY_ICON_ACCENT_FILL,
  });
}

/** Builds a minimal valid `AvailableModel` fixture for `presentModel` smoke checks. */
function makeAvailableModel(
  id: string,
  description: string,
  supportedEfforts: readonly ("low" | "medium" | "high" | "xhigh")[] = [],
): AvailableModel {
  return {
    id,
    model: id,
    displayName: id,
    description,
    isDefault: false,
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: supportedEfforts.map((reasoningEffort) => ({
      reasoningEffort,
      label: reasoningEffort,
      description: reasoningEffort,
    })),
  };
}

/** Verifies `presentModel` promotes `xhigh` on `gemini-4-neon` and warns on third-party models. */
function runPresentModelScenario(expect: ExpectFn): void {
  const present = antigravityDialect.presentModel;
  const neon = makeAvailableModel(GEMINI_MODEL_ID, "", [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  const neonNoXhigh = makeAvailableModel(GEMINI_MODEL_ID, "", ["high"]);
  const claude = makeAvailableModel(CLAUDE_MODEL_ID, "");
  const gpt = makeAvailableModel(GPT_MODEL_ID, EXISTING_MODEL_DESCRIPTION);

  const presentedNeon = present?.(neon);
  const presentedNeonNoXhigh = present?.(neonNoXhigh);
  const presentedClaude = present?.(claude);
  const presentedGpt = present?.(gpt);
  const presentedGptTwice =
    presentedGpt === undefined ? undefined : present?.(presentedGpt);

  expect(
    "dialect-present-model-neon-xhigh-and-warning",
    presentedNeon?.description === "" &&
      presentedNeon.defaultReasoningEffort ===
        PREFERRED_NEON_REASONING_EFFORT &&
      presentedNeonNoXhigh?.defaultReasoningEffort === "high" &&
      presentedClaude?.description.includes(RESTRICTED_CLIENTS_SNIPPET) ===
        true &&
      !presentedClaude.description.startsWith(" ") &&
      presentedGpt?.description.startsWith(`${EXISTING_MODEL_DESCRIPTION} `) ===
        true &&
      presentedGpt.description.includes(RESTRICTED_CLIENTS_SNIPPET) &&
      presentedGptTwice?.description === presentedGpt.description,
    {
      neonDefaultEffort: presentedNeon?.defaultReasoningEffort,
      neonFallbackEffort: presentedNeonNoXhigh?.defaultReasoningEffort,
      claudeDescription: presentedClaude?.description,
      gptDescription: presentedGpt?.description,
    },
  );
}

/** Runs all offline component, contract, and asset parity smoke scenarios. */
export async function runComponentSmokeScenarios(
  expect: ExpectFn,
): Promise<void> {
  await runRpcAndDialectSmokeScenarios(expect);
  runPresentModelScenario(expect);
  await runProviderBridgeSmokeScenarios(expect);
  await runAutoCompactSmokeScenarios(expect);
  await runManifestAndSvgParity(expect);
}
