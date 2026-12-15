/**
 * Renders the plugin's original rainbow-and-gem community SVG glyph across
 * every provider and icon surface (sidebar thread rows, composer pickers,
 * thread headers, Provider usage page & sidebar card, and Settings ->
 * Providers). Kept free of plugin-scoped hooks because BB mounts
 * `experimental_providerIcon` inside an ErrorBoundary outside
 * `PluginScopeProvider`.
 */

import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { useId } from "react";
import {
  AGENT_PROVIDER_KIND,
  COMMUNITY_ICON_INTRINSIC_DIMENSION,
  COMMUNITY_ICON_LAYERS,
  COMMUNITY_ICON_VIEWBOX,
  DECLARED_PLUGIN_ICON_NAME,
  REGISTERED_AGENT_PROVIDER_IDS,
} from "./src/icon-spec.ts";

/**
 * Replaces colons and other punctuation React `useId()` may emit because
 * WebKit/Safari SVG `url(#...)` paint servers can fail on colons in fragment
 * identifiers; replacing with a hyphen preserves distinctness across IDs.
 */
const UNSAFE_SVG_ID_CHARS = /[^a-zA-Z0-9_-]/gu;

/** Substitution character for `UNSAFE_SVG_ID_CHARS` that never collides with React `_r_` IDs. */
const SVG_ID_FALLBACK_CHAR = "-" as const;

/** Namespaces React runtime gradient IDs so sibling icons never collide in the DOM. */
const SVG_ID_PREFIX = "agy-icon" as const;

/**
 * Generates instance-unique, WebKit-safe `<defs>` gradient IDs so simultaneous
 * icons on one page never collide or blank out when a sibling container hides.
 */
function AgyProviderIcon({ className }: { className?: string }) {
  const safeInstanceId = `${SVG_ID_PREFIX}-${useId().replace(UNSAFE_SVG_ID_CHARS, SVG_ID_FALLBACK_CHAR)}`;

  return (
    <svg
      width={COMMUNITY_ICON_INTRINSIC_DIMENSION}
      height={COMMUNITY_ICON_INTRINSIC_DIMENSION}
      viewBox={COMMUNITY_ICON_VIEWBOX}
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        {COMMUNITY_ICON_LAYERS.map(({ idSuffix, gradient }) => (
          <linearGradient
            key={idSuffix}
            id={`${safeInstanceId}-${idSuffix}`}
            x1={gradient.x1}
            y1={gradient.y1}
            x2={gradient.x2}
            y2={gradient.y2}
            gradientUnits={gradient.gradientUnits}
          >
            {gradient.stops.map((stop) => (
              <stop
                key={stop.offset}
                offset={stop.offset}
                stopColor={stop.stopColor}
              />
            ))}
          </linearGradient>
        ))}
      </defs>
      {COMMUNITY_ICON_LAYERS.map(({ idSuffix, path }) => (
        <path
          key={idSuffix}
          d={path}
          fill={`url(#${safeInstanceId}-${idSuffix})`}
        />
      ))}
    </svg>
  );
}

/**
 * Registers SVG icon overrides on both provider icon slots and the declared
 * icon registry so every BB surface renders the same rainbow community glyph.
 */
export default definePluginApp((app) => {
  for (const providerId of REGISTERED_AGENT_PROVIDER_IDS) {
    app.slots.experimental_providerIcon({
      providerKind: AGENT_PROVIDER_KIND,
      providerId,
      icon: AgyProviderIcon,
    });
  }
  app.experimental_icons.register({
    name: DECLARED_PLUGIN_ICON_NAME,
    component: AgyProviderIcon,
  });
});
