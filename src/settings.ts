/**
 * Centralizes every plugin setting in one `bb.settings.define` registration so
 * usage refresh controls and auto-compaction share one schema handle without
 * conflicting declarations on the BB plugin server.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { autoCompactThresholdSchema } from "./auto-compact-policy.ts";
import {
  AUTO_COMPACT_ENABLED_DEFAULT,
  AUTO_COMPACT_ENABLED_SETTING_KEY,
  AUTO_COMPACT_TOKEN_LOCALE,
  AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
  AUTO_COMPACT_TOKEN_THRESHOLD_MAX,
  AUTO_COMPACT_TOKEN_THRESHOLD_MIN,
  AUTO_COMPACT_TOKEN_THRESHOLD_SETTING_KEY,
  MANUAL_USAGE_REFRESH_ENABLED_DEFAULT,
  MANUAL_USAGE_REFRESH_ENABLED_SETTING_KEY,
} from "./constants.ts";

const MANUAL_USAGE_SETTING_LABEL = "Manual quota refresh" as const;
const MANUAL_USAGE_SETTING_DESCRIPTION =
  "Allow explicit Refresh actions in Provider usage to run `agy usage --json` (falling back to `agy -p /usage` on older CLIs; 5-minute cooldown after a successful read). Background polling is always disabled." as const;
const ENABLED_SETTING_LABEL = "Auto-compact idle threads" as const;
const ENABLED_SETTING_DESCRIPTION =
  "Compact idle Antigravity threads between turns once context usage reaches the token threshold. Never steers active turns or sends synthetic continuation prompts; manual /compact stays available." as const;
const THRESHOLD_SETTING_LABEL = "Auto-compact token threshold" as const;
const THRESHOLD_SETTING_DESCRIPTION =
  `Token ceiling (${AUTO_COMPACT_TOKEN_THRESHOLD_MIN.toLocaleString(AUTO_COMPACT_TOKEN_LOCALE)} to ` +
  `${AUTO_COMPACT_TOKEN_THRESHOLD_MAX.toLocaleString(AUTO_COMPACT_TOKEN_LOCALE)}) that triggers idle ` +
  "between-turn compaction on Antigravity threads when Auto-compact idle threads is enabled.";

/** Registers all user-tunable plugin settings once per server lifecycle. */
export function definePluginSettings(bb: BbPluginApi) {
  return bb.settings.define({
    [MANUAL_USAGE_REFRESH_ENABLED_SETTING_KEY]: {
      type: "boolean",
      label: MANUAL_USAGE_SETTING_LABEL,
      description: MANUAL_USAGE_SETTING_DESCRIPTION,
      default: MANUAL_USAGE_REFRESH_ENABLED_DEFAULT,
    },
    [AUTO_COMPACT_ENABLED_SETTING_KEY]: {
      type: "boolean",
      label: ENABLED_SETTING_LABEL,
      description: ENABLED_SETTING_DESCRIPTION,
      default: AUTO_COMPACT_ENABLED_DEFAULT,
    },
    [AUTO_COMPACT_TOKEN_THRESHOLD_SETTING_KEY]: {
      type: "number",
      label: THRESHOLD_SETTING_LABEL,
      description: THRESHOLD_SETTING_DESCRIPTION,
      experimental_schema: autoCompactThresholdSchema,
      default: AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
    },
  });
}

export type PluginSettingsHandle = ReturnType<typeof definePluginSettings>;
