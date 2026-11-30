/**
 * Renders the plugin's original neutral community SVG glyph across every
 * provider and icon surface (sidebar thread rows, composer pickers, thread
 * headers, Provider usage page & sidebar card, and Settings -> Providers).
 * Kept stateless and free of plugin-scoped hooks because BB mounts
 * `experimental_providerIcon` inside an ErrorBoundary outside
 * `PluginScopeProvider`.
 */

import { definePluginApp } from "@get-bb/plugin-sdk/app";
import {
  AGENT_PROVIDER_KIND,
  COMMUNITY_ICON_ACCENT_FILL,
  COMMUNITY_ICON_CHEVRON_PATH,
  COMMUNITY_ICON_DIAMOND_PATH,
  COMMUNITY_ICON_INTRINSIC_DIMENSION,
  COMMUNITY_ICON_PRIMARY_FILL,
  COMMUNITY_ICON_VIEWBOX,
  DECLARED_PLUGIN_ICON_NAME,
  REGISTERED_AGENT_PROVIDER_IDS,
} from "./src/icon-spec.ts";

/** Stateless geometric icon rendered without SVG paint-server IDs. */
function AgyProviderIcon({ className }: { className?: string }) {
  return (
    <svg
      width={COMMUNITY_ICON_INTRINSIC_DIMENSION}
      height={COMMUNITY_ICON_INTRINSIC_DIMENSION}
      viewBox={COMMUNITY_ICON_VIEWBOX}
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d={COMMUNITY_ICON_CHEVRON_PATH}
        fill={COMMUNITY_ICON_PRIMARY_FILL}
      />
      <path d={COMMUNITY_ICON_DIAMOND_PATH} fill={COMMUNITY_ICON_ACCENT_FILL} />
    </svg>
  );
}

/**
 * Registers SVG icon overrides on both provider icon slots and the declared
 * icon registry so every BB surface renders the same neutral community glyph.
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
