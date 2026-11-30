/** Connects opt-in idle-only auto-compaction to BB thread lifecycle events. */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { AutoCompactor } from "./auto-compact.ts";
import { AutoCompactSdkClient } from "./auto-compact-client.ts";
import { ThreadAutoCompactStore } from "./auto-compact-state.ts";
import { definePluginSettings, type PluginSettingsHandle } from "./settings.ts";

/**
 * Registers idle-only auto-compaction lifecycle listeners using the shared
 * plugin settings handle; never subscribes to active-turn event streams or
 * sends synthetic continuation turns.
 */
export function registerAutoCompaction(
  bb: BbPluginApi,
  settings: PluginSettingsHandle = definePluginSettings(bb),
): void {
  const lifecycle = new AbortController();
  const store = new ThreadAutoCompactStore();
  const compactor = new AutoCompactor(
    new AutoCompactSdkClient(bb, settings, lifecycle.signal),
    lifecycle,
    store,
  );

  bb.events.on("thread.active", ({ thread }) => {
    compactor.handleThreadActive(thread.id);
  });
  bb.events.on("thread.idle", ({ thread }) =>
    compactor.handleThreadIdle(thread),
  );
  bb.events.on("thread.archived", ({ thread }) => {
    compactor.forgetThread(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    compactor.forgetThread(thread.id);
  });
  bb.onDispose(() => {
    compactor.dispose();
  });
}
