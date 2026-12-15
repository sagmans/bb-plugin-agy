/**
 * Centralizes the original community glyph geometry, rainbow-and-gem linear
 * gradient specs, and slot identifiers so static SVG assets and React icon
 * rendering stay synchronized without redistributing third-party artwork.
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

/** Keeps gradient endpoints locked to the 16x16 icon coordinate grid across layers. */
const COMMUNITY_ICON_GRADIENT_UNITS = "userSpaceOnUse" as const;

/** Single stop inside a shared linear SVG gradient definition. */
interface LinearGradientStop {
  readonly offset: string;
  readonly stopColor: string;
}

/** Coordinates and color stops shared by `app.tsx` and `icons/antigravity-logo.svg`. */
interface LinearGradientSpec {
  readonly x1: string;
  readonly y1: string;
  readonly x2: string;
  readonly y2: string;
  readonly gradientUnits: typeof COMMUNITY_ICON_GRADIENT_UNITS;
  readonly stops: readonly LinearGradientStop[];
}

/** Pairs one icon path with its gradient suffix and paint-server definition. */
interface CommunityIconLayer {
  readonly idSuffix: string;
  readonly path: string;
  readonly gradient: LinearGradientSpec;
}

/** Namespaces static `<linearGradient>` IDs inside `icons/antigravity-logo.svg`. */
export const LOGO_SVG_ID_PREFIX = "agy-logo" as const;

/**
 * Ordered glyph layers rendered identically by `app.tsx` and
 * `icons/antigravity-logo.svg`: an end-to-end horizontal rainbow chevron paired
 * with a contrasting vertical pink-to-indigo center diamond.
 */
export const COMMUNITY_ICON_LAYERS: readonly CommunityIconLayer[] = [
  {
    idSuffix: "chevron",
    path: "M8 1.5L14 13.5H11.3L8 6.9L4.7 13.5H2L8 1.5Z",
    gradient: {
      x1: "2",
      y1: "8",
      x2: "14",
      y2: "8",
      gradientUnits: COMMUNITY_ICON_GRADIENT_UNITS,
      stops: [
        { offset: "0%", stopColor: "#EF4444" },
        { offset: "25%", stopColor: "#F59E0B" },
        { offset: "50%", stopColor: "#10B981" },
        { offset: "75%", stopColor: "#3B82F6" },
        { offset: "100%", stopColor: "#8B5CF6" },
      ],
    },
  },
  {
    idSuffix: "diamond",
    path: "M8 10L9.75 12L8 14L6.25 12L8 10Z",
    gradient: {
      x1: "8",
      y1: "10",
      x2: "8",
      y2: "14",
      gradientUnits: COMMUNITY_ICON_GRADIENT_UNITS,
      stops: [
        { offset: "0%", stopColor: "#EC4899" },
        { offset: "100%", stopColor: PROVIDER_ICON_TINT },
      ],
    },
  },
];
