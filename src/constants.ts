/**
 * Centralizes provider identifiers, CLI invocation specs, cache budgets, and
 * native customization paths so server, frontend, and host daemon bundles stay
 * synchronized without inline magic values.
 */

/**
 * Persisted on thread rows; changing this would orphan existing threads. Kept
 * equal to the plugin id (`bb-plugin-agy` -> `agy`) because icon names are
 * namespaced by plugin id, and distinct from the marketplace's `antigravity`
 * plugin so both can be installed side by side.
 */
export const PROVIDER_ID = "agy" as const;

/** Keeps picker, header, and usage card titles uniform across all three bundles. */
export const PROVIDER_DISPLAY_NAME = "Antigravity" as const;

/** Groups Antigravity with ACP-backed harnesses where BB categorizes families. */
export const ACP_PROVIDER_FAMILY = "acp" as const;

/**
 * Connects `server.ts` bridge options to `host.ts` dialect registration without
 * colliding with SDK built-in dialects (`acp`, `cursor`, `grok`, `omp`, `opencode`).
 */
export const ACP_DIALECT_ID = PROVIDER_ID;

/** Relies on portable host toolchain lookup plus GUI `PATH` fallbacks at runtime. */
export const AGY_COMMAND = "agy" as const;

/** Selects Antigravity's stdio JSON-RPC mode instead of launching the interactive TUI. */
export const AGY_ACP_ARGS: readonly string[] = ["acp"];

/** Forces `agy acp` to complete OAuth sign-in and exit rather than serving sessions. */
export const AGY_LOGIN_FLAG = "--login" as const;

/**
 * Runs interactive Google sign-in and exits immediately instead of opening an
 * interactive TUI session when credentials expire.
 */
export const AGY_LOGIN_COMMAND = [
  AGY_COMMAND,
  ...AGY_ACP_ARGS,
  AGY_LOGIN_FLAG,
].join(" ");

/**
 * Queries account quota via `agy 1.5.22+`'s dedicated `usage` subcommand on
 * explicit manual refresh so checking quota never opens an agent session,
 * consumes tokens, or starts an interactive OAuth browser flow when signed out.
 */
export const AGY_USAGE_ARGS: readonly string[] = ["usage", "--json"];

/**
 * Legacy print-mode quota invocation used strictly as a one-shot fallback when
 * a host runs an older `agy < 1.5.22` CLI without the `usage` subcommand.
 */
export const AGY_LEGACY_USAGE_ARGS: readonly string[] = [
  "-p",
  "/usage",
  "--output-format",
  "json",
];

/**
 * Bounds a hung `agy` process well inside BB's 45-second usage RPC deadline so
 * usage panels degrade cleanly instead of timing out the entire RPC channel.
 */
export const USAGE_TIMEOUT_MS = 20_000 as const;

/**
 * Bounds the server-to-host private usage RPC slightly above `USAGE_TIMEOUT_MS`
 * plus kill-settle cleanup so subprocess timeouts report cleanly rather than
 * hitting the outer host RPC deadline first.
 */
export const HOST_USAGE_RPC_TIMEOUT_MS = 30_000 as const;

/** Guards memory if CLI output ever misbehaves; normal JSON is ~2 KiB. */
export const USAGE_MAX_BUFFER_BYTES = 1_048_576 as const;

/**
 * Bounds post-SIGTERM cleanup so a child ignoring polite termination escalates
 * to `SIGKILL` instead of holding a usage probe open indefinitely.
 */
export const USAGE_KILL_SETTLE_TIMEOUT_MS = 1_000 as const;

/**
 * Coalesces concurrent manual quota refreshes on the host worker without
 * masking explicit post-cooldown checks.
 */
export const BRIDGE_USAGE_CACHE_TTL_MS = 10_000 as const;

/**
 * Enforces a minimum interval between explicit manual quota refreshes after a
 * successful read so repeated clicks never hammer Google's usage backend.
 */
export const MANUAL_USAGE_COOLDOWN_MS = 300_000 as const;

/** Keeps the manual quota refresh setting key synchronized across schema and docs. */
export const MANUAL_USAGE_REFRESH_ENABLED_SETTING_KEY =
  "manualUsageRefreshEnabled" as const;

/** Allows explicit user-triggered quota refreshes while passive polling stays off. */
export const MANUAL_USAGE_REFRESH_ENABLED_DEFAULT = true as const;

/**
 * Detects signed-out OAuth prompts emitted by `agy acp` discovery and legacy
 * `agy -p /usage` probes so the plugin can stop the child immediately instead
 * of waiting out the full timeout.
 */
export const AGY_AUTH_REQUIRED_MARKER = "Authentication required" as const;

/**
 * Detects fast signed-out failures written to stderr by `agy usage --json`
 * (`agy 1.5.22+`), which exits without launching an interactive OAuth flow.
 */
export const AGY_USAGE_SIGN_IN_MARKER =
  "Please sign in to view account usage" as const;

/** All CLI markers indicating an unauthenticated `agy` quota probe across versions. */
export const AGY_USAGE_AUTH_MARKERS: readonly string[] = [
  AGY_AUTH_REQUIRED_MARKER,
  AGY_USAGE_SIGN_IN_MARKER,
];

/** Directs users to vetted manual CLI setup rather than unverified remote scripts. */
export const AGY_INSTALL_URL = "https://antigravity.google/docs" as const;

/** Satisfies the ACP maintenance dialect contract when SDK callers inspect installer metadata. */
export const AGY_INSTALLER_URL =
  "https://antigravity.google/cli/install.sh" as const;

/** Prefixes host-daemon log lines so failures are attributable in shared logs. */
export const LOG_PREFIX = `[${PROVIDER_ID}]`;

/** Antigravity's usage payload omits plan names, so no badge is synthesized. */
export const USAGE_PLAN_LABEL: string | null = null;

/** Matches `bb.branding.experimental_icons` in `package.json` so manifest icons resolve. */
export const ICON_NAME = PROVIDER_ID;

/**
 * Single owner of the `<pluginId>/<iconName>` identifier shared by `server.ts`
 * provider registration and `app.tsx` icon slot overrides.
 */
export const DECLARED_PLUGIN_ICON_NAME = `${PROVIDER_ID}/${ICON_NAME}` as const;

/**
 * Tints BB's CSS mask fallback in the diamond gradient's indigo accent before
 * the deferred `app.js` bundle mounts the rainbow React SVG component.
 */
export const PROVIDER_ICON_TINT = "#6366F1" as const;

/**
 * Window label tokens shared by the host (`usage.ts`, which builds labels) and
 * the server (`usage-source.ts`, which derives `kind`/`model` from them); one
 * owner keeps the two bundles from drifting apart silently.
 */
export const WEEKLY_WINDOW_LABEL = "Weekly" as const;
export const FIVE_HOUR_WINDOW_LABEL = "5 hours" as const;
export const WINDOW_LABEL_SEPARATOR = " · " as const;

/**
 * Home-relative directories appended to `PATH` when BB launches from macOS
 * Dock/Finder with a minimal GUI environment lacking `~/.local/bin`.
 */
export const USER_RELATIVE_BIN_DIRS: readonly string[] = [
  ".local/bin",
  ".local/share/mise/shims",
  ".asdf/shims",
];

/** Standard POSIX binary locations ensured on `PATH` for GUI-launched daemons. */
export const SYSTEM_BIN_DIRS: readonly string[] = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

/**
 * Permission modes supported by BB's ACP runtime (`approvalEnforcedBy: "runtime"`).
 */
export const PERMISSION_MODES = ["accept-edits", "full"] as const;

/**
 * Reasoning effort ladder matching `agy --effort` and built-in BB harnesses,
 * paired with composer labels so capabilities and UI options stay aligned.
 */
export const REASONING_LEVEL_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
] as const;

/** Derives capability ids from `REASONING_LEVEL_OPTIONS` so the two lists cannot diverge. */
export const REASONING_LEVELS = REASONING_LEVEL_OPTIONS.map(
  (option) => option.id,
);

/**
 * Mirrors all official Antigravity customization discovery directories
 * (`.gemini`, `.agents`, `.agent`, `_agents`, `_agent`) so BB indexes native
 * `/` and `$` skills in the composer without re-injecting duplicates.
 */
export const NATIVE_SKILL_ROOTS = {
  user: [
    ".gemini/antigravity-cli/skills",
    ".gemini/antigravity-cli/builtin/skills",
    ".gemini/skills",
    ".gemini/config/skills",
    { path: ".gemini/config/plugins", recursive: true },
    ".agents/skills",
    ".agent/skills",
    "_agents/skills",
    "_agent/skills",
  ],
  project: [
    { path: ".agents/skills", ancestors: true },
    { path: ".agent/skills", ancestors: true },
    { path: "_agents/skills", ancestors: true },
    { path: "_agent/skills", ancestors: true },
  ],
} as const;

/** Keeps setting keys synchronized across schema registration, docs, and CLI examples. */
export const AUTO_COMPACT_ENABLED_SETTING_KEY = "autoCompactEnabled" as const;
export const AUTO_COMPACT_TOKEN_THRESHOLD_SETTING_KEY =
  "autoCompactTokenThreshold" as const;

/** Enables idle-only between-turn compaction at 250K by default without mid-turn loops. */
export const AUTO_COMPACT_ENABLED_DEFAULT = true as const;

/**
 * Default token cap enforced on idle Antigravity threads when idle
 * auto-compaction is enabled, staying below `agy`'s 512K backend ceiling.
 */
export const AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT = 250_000 as const;

/** Lower bound prevents accidental tiny thresholds that compact every turn. */
export const AUTO_COMPACT_TOKEN_THRESHOLD_MIN = 1_000 as const;

/** Upper bound accommodates current 1M and near-term 2M context windows. */
export const AUTO_COMPACT_TOKEN_THRESHOLD_MAX = 2_000_000 as const;

/** Prevents stalled loopback reads (`context`, `events.list`, `threads.get`) from wedging per-thread locks. */
export const AUTO_COMPACT_READ_TIMEOUT_MS = 15_000 as const;

/**
 * Allows full LLM summarization during idle `threads.compact` RPCs to settle
 * without falsely timing out large context windows.
 */
export const AUTO_COMPACT_COMPACT_TIMEOUT_MS = 120_000 as const;

/** Caps the in-memory thread tracker so long-lived bb servers stay bounded. */
export const AUTO_COMPACT_MAX_TRACKED_THREADS = 1_000 as const;

/**
 * Bounds lifecycle boundary events scanned per check so `turn/started`,
 * `thread/compacted`, and user requests remain visible even on long turns.
 */
export const AUTO_COMPACT_BOUNDARY_EVENTS_LIMIT = "20" as const;

/**
 * Bounds recent item events scanned to detect compaction turns without loading
 * full conversation histories over loopback.
 */
export const AUTO_COMPACT_ITEM_EVENTS_LIMIT = "100" as const;

/**
 * Fetches only the newest context usage watermark independently of item volume
 * so high tool counts never age out stale-usage detection.
 */
export const AUTO_COMPACT_USAGE_EVENTS_LIMIT = "1" as const;

/** Shared locale formatting token counts consistently across settings. */
export const AUTO_COMPACT_TOKEN_LOCALE = "en-US" as const;

/** Shared BB SDK content block type used when classifying `/compact` commands. */
export const AUTO_COMPACT_TEXT_BLOCK_TYPE = "text" as const;

/** Identifies first-party Gemini models allowed across general ACP clients. */
export const GEMINI_MODEL_ID_PREFIX = "gemini-" as const;

/** Preferred Gemini default model promoted when normalizing catalog defaults and reasoning effort. */
export const DEFAULT_GEMINI_MODEL_ID = "gemini-4-neon" as const;

/** Default thinking level preferred for `gemini-4-neon` when supported by the model catalog. */
export const PREFERRED_NEON_REASONING_EFFORT = "xhigh" as const;

/** Provider bridge RPC method name for model catalog discovery. */
export const MODEL_LIST_RPC_METHOD = "model/list" as const;

/** Session option key checked alongside `options.model` when blocking third-party models. */
export const MODEL_OPTION_KEY = "model" as const;

/** Overall deadline for spawning `agy acp` and completing initial session discovery. */
export const MODEL_LIST_TIMEOUT_MS = 30_000 as const;

/** Budget for probing Gemini models' thinking levels via `session/set_config_option`. */
export const MODEL_LIST_REASONING_TIMEOUT_MS = 5_000 as const;

/** Cache TTL for full `model/list` results when `selectedModel` is omitted. */
export const MODEL_LIST_CACHE_TTL_MS = 60_000 as const;

/** Upper bound on a single JSON-RPC stdout frame read from `agy acp` during discovery. */
export const MODEL_LIST_MAX_LINE_BYTES = 1_048_576 as const;

/** Matches BB SDK's `availableModelSchema` cap on attached `sessionOptions`. */
export const MODEL_LIST_MAX_SESSION_OPTIONS = 64 as const;

/** Matches BB SDK's cap (`1e3`) on values per selectable session option. */
export const MODEL_LIST_MAX_OPTION_VALUES = 1_000 as const;

/** Polite SIGTERM grace window before escalating an active ACP discovery child to SIGKILL. */
export const MODEL_LIST_KILL_SETTLE_TIMEOUT_MS = 1_000 as const;

/** ACP wire protocol version negotiated during `agy acp` model discovery. */
export const ACP_CLIENT_PROTOCOL_VERSION = 1 as const;

/** Honest ACP client identity matching BB's core bridge without spoofing allowlisted IDEs. */
export const ACP_CLIENT_INFO = { name: "bb", version: "1.0.0" } as const;

/** Actionable sign-in recovery message emitted when `agy acp` reports unauthenticated discovery. */
export const AGY_AUTH_REQUIRED_DISCOVERY_MESSAGE =
  `${AGY_AUTH_REQUIRED_MARKER}. Run \`${AGY_LOGIN_COMMAND}\` on the machine to sign in.` as const;

/** User-facing message returned when `agy` cannot be resolved during host discovery or health checks. */
export const AGY_NOT_INSTALLED_MESSAGE =
  "Antigravity CLI (`agy`) is not installed on this machine." as const;

/** Static error returned when a caller requests a blocked third-party model on Antigravity. */
export const BLOCKED_NON_GEMINI_MODEL_MESSAGE =
  "Non-Gemini models are disabled for Antigravity in bb. Choose a Gemini model (for example, gemini-4-neon)." as const;

/**
 * Defense-in-depth warning attached if `presentModel` ever sees a non-Gemini
 * model outside the strict Gemini-only bridge wrapper.
 */
export const THIRD_PARTY_MODEL_WARNING =
  "Compliance notice: Google Antigravity ACP docs restrict third-party models to JetBrains, Android Studio, Zed, and Xcode. Prefer Gemini models in bb." as const;

/** Matches BB's HTTP 404 status when a host or thread has been removed. */
export const HTTP_NOT_FOUND = 404 as const;
