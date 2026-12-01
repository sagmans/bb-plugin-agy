/**
 * Registers Google Antigravity (`agy`) as a strict Gemini-only BB agent
 * harness, attaches its manual-only `provider-usage.v1` quota source, and wires
 * idle-only 250K auto-compaction so threads, pickers, `/compact`, native
 * skills, and usage surfaces behave cleanly without background polling or
 * synthetic mid-turn continuation loops.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerAutoCompaction } from "./src/auto-compact.ts";
import {
  ACP_DIALECT_ID,
  ACP_PROVIDER_FAMILY,
  AGY_ACP_ARGS,
  AGY_COMMAND,
  AGY_INSTALL_URL,
  AGY_LOGIN_COMMAND,
  DECLARED_PLUGIN_ICON_NAME,
  DEFAULT_GEMINI_MODEL_ID,
  NATIVE_SKILL_ROOTS,
  PERMISSION_MODES,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ICON_TINT,
  PROVIDER_ID,
  REASONING_LEVEL_OPTIONS,
  REASONING_LEVELS,
} from "./src/constants.ts";
import { definePluginSettings } from "./src/settings.ts";
import { registerUsageSource } from "./src/usage-source.ts";

/** Fails closed if `package.json` name ever diverges from the persisted provider id. */
class PluginIdMismatchError extends Error {
  constructor(pluginId: string) {
    super(
      `Expected pluginId "${PROVIDER_ID}" to match provider id, received "${pluginId}".`,
    );
    this.name = "PluginIdMismatchError";
  }
}

/**
 * Wires provider capabilities, quota RPCs, and auto-compaction into one server
 * lifecycle scope so `bb plugin reload agy` disposes every listener cleanly.
 */
export default function plugin(bb: BbPluginApi) {
  if (bb.pluginId !== PROVIDER_ID) {
    throw new PluginIdMismatchError(bb.pluginId);
  }

  const registration = bb.providers.register({
    id: PROVIDER_ID,
    displayName: PROVIDER_DISPLAY_NAME,
    family: ACP_PROVIDER_FAMILY,
    icon: DECLARED_PLUGIN_ICON_NAME,
    strings: {
      signInHint: `Run \`${AGY_LOGIN_COMMAND}\` on the machine to sign in.`,
      expiredHint: `Your ${PROVIDER_DISPLAY_NAME} session expired. Run \`${AGY_LOGIN_COMMAND}\` to sign in again, then reload.`,
      installUrl: AGY_INSTALL_URL,
      iconTint: {
        light: PROVIDER_ICON_TINT,
        dark: PROVIDER_ICON_TINT,
      },
    },
    experimental_visibility: "installed",
    experimental_bridgeOptions: {
      acpDialect: ACP_DIALECT_ID,
      reasoningProbePriorityModelIds: [DEFAULT_GEMINI_MODEL_ID],
      acpLaunchSpec: {
        displayName: PROVIDER_DISPLAY_NAME,
        command: AGY_COMMAND,
        args: [...AGY_ACP_ARGS],
        env: {},
      },
    },
    // `usage: false` keeps generic `system/usage-limits` callers from bypassing
    // `UsageSource`'s manual-only refresh and cooldown gates; `installation: false`
    // prevents unpinned remote `curl | sh` execution from BB's UI.
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: [...PERMISSION_MODES],
      reasoningLevels: [...REASONING_LEVELS],
    },
    reasoningLevels: REASONING_LEVEL_OPTIONS.map((option) => ({ ...option })),
    composerActions: [],
    models: { scope: "host" },
    experimental_nativeSkillRoots: {
      user: [...NATIVE_SKILL_ROOTS.user],
      project: [...NATIVE_SKILL_ROOTS.project],
    },
  });

  bb.onDispose(() => {
    registration.dispose();
  });

  const settings = definePluginSettings(bb);
  registerUsageSource(bb, settings);
  registerAutoCompaction(bb, settings);
}
