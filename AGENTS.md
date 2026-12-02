# AGENTS.md

A bb plugin that registers Google Antigravity (`agy` CLI) as a strict
Gemini-only ACP agent provider, with `gemini-4-neon` defaulting to `xhigh`
reasoning effort, manual-only `provider-usage.v1` quota collection, and
idle-only 250K auto-compaction.
For install and usage, see [`README.md`](README.md). Marketplace overview text
lives in [`PLUGIN_OVERVIEW.md`](PLUGIN_OVERVIEW.md); security and disclosure
rules live in [`SECURITY.md`](SECURITY.md).

## Runtime boundary and module map

bb loads three bundles from `package.json` → `bb`:

| Entry / Module | Runs in | Owns |
| --- | --- | --- |
| `server.ts` | bb server | Provider registration, startup `pluginId` check, quota RPC + idle auto-compact wiring |
| `host.ts` | host daemon | Strict Gemini-only ACP bridge export and private manual-only usage RPC entry |
| `app.tsx` | bb web UI | Provider SVG icon slots (`agy`, `acp-antigravity-acp`, `agy/agy`) |
| `src/constants.ts` | shared | IDs, CLI args, cache/cooldown/timeout budgets, customization roots, setting keys |
| `src/settings.ts` | bb server | Single `bb.settings.define` registration for manual refresh and idle compaction |
| `src/icon-spec.ts`, `icons/*.svg` | web UI / static | Shared `16x16` icon geometry and palette (checked for parity in smoke) |
| `src/provider-bridge.ts`, `src/gemini-policy.ts`, `src/model-list*.ts`, `src/acp-discovery-client.ts`, `src/process-stop.ts` | host daemon | Direct Gemini-only `model/list` ACP discovery (zero non-Gemini config probes), Gemini allowlist policy, neutral process teardown, and fail-closed `thread/*`/`turn/*` guard |
| `src/dialect.ts` | host daemon | Non-spawning `readAccount`/bridge `readUsage`, `gemini-4-neon` `xhigh` default, private host usage reader |
| `src/usage.ts`, `src/usage-exec.ts`, `src/usage-exec-policy.ts` | host daemon | Portable streaming `agy usage --json` (with `< 1.5.22` `-p /usage` fallback), dual-stream early auth stop, `AgyUsageFailureKind`, bucket normalization |
| `src/usage-source.ts`, `src/usage-rpc-contract.ts` | bb server | `provider-usage.v1` + private host RPC schemas, label mapping, manual-only refresh gate, 5-min cooldown |
| `src/auto-compact*.ts` | bb server | Event analysis, idle policy, bounded LRU state, bounded idle reads, SDK transport, coordinator + registration |
| `skills/agy-provider/SKILL.md` | bb skill loader | Provider, quota, and compaction configuration reference for sessions |

Do not put magic literals inline. Define shared constants in `src/constants.ts`
(or `src/icon-spec.ts` for icon geometry) and module-local constants at the top
of each file.

## Stable invariants

- **Synchronized IDs:** Plugin id, provider id, ACP dialect id, and icon key are
  all `agy` (`DECLARED_PLUGIN_ICON_NAME` = `agy/agy`). `server.ts` fails closed
  if `bb.pluginId !== PROVIDER_ID`. Thread rows persist `providerId`, so
  changing it orphans existing threads.
- **No marketplace collision:** The id `antigravity` belongs to another
  marketplace plugin. Never use it.
- **Credential isolation:** Credentials stay inside the `agy` CLI. This plugin
  spawns only `agy acp` and explicit manual `agy usage --json` (falling back
  once to `agy -p /usage --output-format json` on older `agy < 1.5.22`)
  via `experimental_spawnPortableProcess`. Never read, store, or log tokens,
  account emails, or child `stderr` OAuth URLs.
- **Strict Gemini-only bridge:** `src/provider-bridge.ts` handles `model/list`
  directly via `src/model-list.ts` so non-Gemini models are dropped before any
  `session/set_config_option` probe, and rejects non-Gemini `thread/*` and
  `turn/*` requests (`-32602`) before reaching `agy acp`. Keep `presentModel`
  promoting `xhigh` on `gemini-4-neon` when supported and warning on non-Gemini
  IDs as defense in depth.
- **Zero background polling or synthetic continuations:** `UsageSource.collect`
  with `refresh: false` and `dialect.maintenance.readAccount()` must never spawn
  `agy usage` (or legacy `agy -p /usage`). Manual refresh enforces
  `MANUAL_USAGE_COOLDOWN_MS` (5 min) after successful reads and respects
  `manualUsageRefreshEnabled`. Auto-compact defaults to `true` (`250000`
  tokens, idle-only between turns), never subscribes to
  `experimental_thread.events`, and never calls `threads.send`.
- **Fail-closed health & installers:** `readAccount` checks local executable
  resolution (`resolveCommand(AGY_COMMAND)`) and throws
  `AgyAccountProbeError("not_installed")` when missing. Keep
  `maintenance.installation: false` so BB never runs remote installer scripts.
- **Bounded subprocesses:** Every manual `agy` quota probe enforces
  `USAGE_TIMEOUT_MS`, `USAGE_MAX_BUFFER_BYTES`, `USAGE_KILL_SETTLE_TIMEOUT_MS`,
  and immediate stop once any `AGY_USAGE_AUTH_MARKERS` string appears on
  `stdout` or `stderr`.
- **TypeScript & size gates:** `tsconfig.json` enables `erasableSyntaxOnly: true`
  so Node `>=22.18` (`engines.node`) runs TypeScript contributor scripts
  directly without a build step (bb executes built plugin bundles inside its own
  runtime). Avoid `enum` and constructor parameter properties. Keep every
  authored file under 500 physical lines, `jscpd --threshold 0` at zero clones,
  and `lizard -C 15 -L 100` warning-free.

## Commands

| Goal | Command |
| --- | --- |
| Install from the lockfile | `npm ci --ignore-scripts` |
| Turn on the hooks (once per clone) | `scripts/setup-hooks` |
| Full gate (matches `pre-push` scanners) | `npm run check` |
| Lint, types, duplication | `npm run lint`, `npm run typecheck`, `npm run duplicates` |
| Smoke (subprocess, dialect, RPC, compaction, SVG parity, live read) | `npm run smoke` |
| Build, install, reload in bb | `bb plugin build . && bb plugin install --yes . && bb plugin reload agy` |

## Hooks and delivery

- `.githooks/` holds generic hooks copied from a shared template. Never edit
  `.githooks/{pre-commit,pre-push,commit-msg,...}` or `.githooks/lib/` here.
  Repository checks go in `.githooks/<hook>.d/NN-name`, `scripts/check`, and
  `scripts/lint-sh`.
- `pre-commit` checks the staged index snapshot with Biome (`10-project`) and
  with `shellcheck` + `shfmt` when shell scripts change (`20-shell-lint`).
- `scripts/check` runs `gitleaks`, Biome, `tsc`, `jscpd`, `lizard`, `semgrep`,
  `npm audit`, `osv-scanner`, `bb plugin build`, `shellcheck`, `shfmt`,
  `markdownlint-cli2`, and `npm run smoke`.
- Commits use Conventional Commits with a WHY-focused body and are signed with
  DCO (`git commit -s -S`). Release tags use signed annotated tags
  (`git tag -s vX.Y.Z -m "..."`). Do not use `--no-verify`.
- Development is trunk-based on `main`.

## Dependencies

- `.npmrc` enforces `save-exact=true`, `ignore-scripts=true`, and
  `min-release-age=7`. Keep every version pinned exactly, and bump
  `@get-bb/plugin-sdk` (`bb plugin types`) only once the target SDK version
  satisfies the 7-day minimum release age and passes `npm audit` and
  `osv-scanner`.
- `dist/` and `node_modules/` are build output. Do not commit them.

## References

- bb: <https://github.com/get-bb/bb> (MIT). Plugin authoring guide: run
  `bb guide plugins`, or use bb's built-in `bb-plugin-authoring` skill.
- bb marketplace: <https://github.com/get-bb/marketplace>
- Antigravity CLI docs: <https://antigravity.google/docs>
