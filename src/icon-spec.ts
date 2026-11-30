/**
 * Centralizes the original neutral community glyph geometry, palette, and slot
 * identifiers so static SVG assets and React icon rendering stay synchronized
 * without redistributing third-party trademarked artwork.
 */

import {
  DECLARED_PLUGIN_ICON_NAME,
  PROVIDER_ICON_TINT,
  PROVIDER_ID,
} from "./constants.ts";

export { DECLARED_PLUGIN_ICON_NAME };

/** Targets agent-provider icon slots in BB's shared ProviderIcon host renderer. */
export const AGENT_PROVIDER_KIND = "agent" as const;

/**
 * Id bb assigns when Antigravity is configured through the generic ACP
 * provider instead of this plugin; rendering the same icon keeps legacy
 * threads visually consistent with native `agy` threads.
 */
export const GENERIC_ACP_ANTIGRAVITY_PROVIDER_ID =
  "acp-antigravity-acp" as const;

/** Covers both native plugin threads and legacy generic-ACP threads in one loop. */
export const REGISTERED_AGENT_PROVIDER_IDS: readonly string[] = [
  PROVIDER_ID,
  GENERIC_ACP_ANTIGRAVITY_PROVIDER_ID,
];

/**
 * Matches BB's 16x16 provider icon coordinate grid so optical weight and
 * baseline alignment stay consistent alongside other harness icons.
 */
export const COMMUNITY_ICON_VIEWBOX = "0 0 16 16" as const;

/**
 * Prevents iOS and macOS WebKit from falling back to the 300px replaced-element
 * intrinsic width when BB's `ProviderIcon` host wrapper applies `min-w-max`
 * (`min-width: max-content`) while passing `size-full` (`width: 100%`), which
 * otherwise crushes the adjacent mobile composer model label down to 0px. A
 * 1px presentation floor stays below every host icon size (`size-3.5`,
 * `size-4`, `size-6`) so CSS utility classes always govern the rendered box.
 */
export const COMMUNITY_ICON_INTRINSIC_DIMENSION = 1 as const;

/** Original geometric upward chevron representing the community ACP provider. */
export const COMMUNITY_ICON_CHEVRON_PATH =
  "M8 1.5L14 13.5H11.3L8 6.9L4.7 13.5H2L8 1.5Z" as const;

/** Original centered geometric diamond paired with the outer chevron. */
export const COMMUNITY_ICON_DIAMOND_PATH =
  "M8 10L9.75 12L8 14L6.25 12L8 10Z" as const;

/** Neutral indigo-slate primary fill shared by the React component and logo SVG. */
export const COMMUNITY_ICON_PRIMARY_FILL = PROVIDER_ICON_TINT;

/** Neutral slate accent fill shared by the React component and logo SVG. */
export const COMMUNITY_ICON_ACCENT_FILL = "#64748B" as const;
