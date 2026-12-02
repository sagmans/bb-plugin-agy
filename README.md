# bb-plugin-agy

A [bb](https://github.com/get-bb/bb) plugin that runs Google Antigravity
(`agy`) as a first-class ACP agent provider. It strictly allows only Gemini
models (blocking third-party Claude/GPT models at the host bridge), defaults
`gemini-4-neon` to `xhigh` reasoning effort, surfaces on-demand host quota in
**Provider usage**, and runs idle-only auto-compaction at 250K tokens without
synthetic continuation loops.

The plugin id and the provider id are both `agy`. This id is distinct from the
`antigravity` plugin in the bb marketplace, so both can be installed side by
side.

## Requirements

- bb `0.49` or later (`@get-bb/plugin-sdk` `0.6.132` or later).
- A signed-in `agy` CLI installation on the machine hosting your threads
  (`agy acp --login`). Install instructions: <https://antigravity.google/docs>.
- Node.js `22.18` or later when running contributor TypeScript scripts locally
  (`npm run smoke`, `npm run check`); bb itself runs built plugin bundles inside
  its own runtime and does not enforce `engines.node`.

## Google Antigravity ToS and ACP guidance

- **Supported ACP and subagent usage:** Google's updated Terms of Service
  (<https://antigravity.google/terms>) explicitly permit running the unmodified
  `agy` harness via ACP (`agy acp`), calling it as a tool or subagent from
  another harness, and running `agy` in headless mode, and scope any ToS
  enforcement strictly to Antigravity access with an appeal path (never the
  broader Google account). Extracting OAuth tokens outside the `agy` runtime,
  repurposing `agy` as a raw model proxy, and pooling/sharing accounts remain
  prohibited — `bb-plugin-agy` never reads or stores credentials.
- **Strict Gemini-only enforcement:** Google's ACP documentation
  (<https://antigravity.google/docs/ide/extensions/acp>) restricts third-party
  models (`claude-*`, `gpt-*`) to JetBrains, Android Studio, Zed, and Xcode.
  This plugin discovers only Gemini models during `model/list` (filtering out
  non-Gemini entries before any `session/set_config_option` thinking-level
  probe) and rejects non-Gemini `thread/*` and `turn/*` requests at the host
  bridge before they reach `agy acp`. When supported, `gemini-4-neon` defaults
  to `xhigh` reasoning effort.
- **No background polling:** Passive UI loads and provider health checks never
  spawn `agy usage` (or legacy `agy -p /usage`). Quota is fetched only when you
  click **Refresh**, with a 5-minute cooldown after a successful read.
- **Idle-only compaction:** Automatic compaction defaults to enabled at
  `250000` tokens between turns and never steers active turns or sends
  synthetic continuation prompts.

## Install

Install directly from GitHub with bb:

```sh
bb plugin install https://github.com/sagmans/bb-plugin-agy
```

Or build and install from a local clone for development:

```sh
git clone https://github.com/sagmans/bb-plugin-agy.git
cd bb-plugin-agy
npm ci --ignore-scripts
bb plugin build .
bb plugin install --yes .
```

After a local edit:

```sh
bb plugin build . && bb plugin reload agy
```

## Architecture

- **`server.ts`, `src/settings.ts`**: Registers the `agy` provider (models,
  reasoning levels, ACP permission modes, `/compact`, native skill roots,
  sign-in hint), verifies `bb.pluginId === "agy"`, defines plugin settings, and
  attaches manual-only quota RPCs and idle-only auto-compaction.
- **`src/auto-compact.ts`, `src/auto-compact-client.ts`,
  `src/auto-compact-state.ts`, `src/auto-compact-policy.ts`,
  `src/auto-compact-events.ts`, `src/auto-compact-idle-read.ts`**: Idle-only
  between-turn compaction (default `250000` tokens) with scoped in-flight
  invalidation, bounded LRU watermarks, and zero synthetic `threads.send` calls.
- **`app.tsx`, `src/icon-spec.ts`, `icons/*.svg`**: Mounts the SVG icon on
  `app.slots.experimental_providerIcon` and `app.experimental_icons`.
- **`host.ts`, `src/provider-bridge.ts`, `src/gemini-policy.ts`,
  `src/model-list*.ts`, `src/acp-discovery-client.ts`, `src/process-stop.ts`,
  `src/dialect.ts`**: Wraps BB's ACP provider
  bridge to enforce Gemini-only models (direct Gemini-only `model/list` ACP
  discovery with zero non-Gemini config probes plus fail-closed
  `thread/*`/`turn/*` rejection), promotes `xhigh` default effort on
  `gemini-4-neon`, keeps `readAccount` non-spawning, and exposes a private host
  RPC for manual quota reads so generic `system/usage-limits` callers cannot
  bypass `UsageSource`.
- **`src/usage.ts`, `src/usage-exec.ts`, `src/usage-exec-policy.ts`**: Spawns
  `agy usage --json` (falling back once to `agy -p /usage --output-format json`
  on older `agy < 1.5.22`) on explicit manual refresh with GUI `PATH` fallbacks,
  dual-stream `stdout`/`stderr` signed-out detection, and typed failure
  classification.
- **`src/usage-source.ts`, `src/usage-rpc-contract.ts`**: Defines the
  `provider-usage.v1` schema and window mappers with passive-polling suppression
  and a 5-minute cooldown between successful manual refreshes.
- **`src/constants.ts`, `skills/agy-provider/SKILL.md`**: Shared constants and
  bundled provider skill.

## Settings

Configure under **Settings -> Installed plugins -> Antigravity** or via CLI:

```sh
bb plugin config agy
bb plugin config agy set manualUsageRefreshEnabled true
bb plugin config agy set autoCompactEnabled true
bb plugin config agy set autoCompactTokenThreshold 250000
```

| Setting | Default | Range / Behavior |
| --- | --- | --- |
| `manualUsageRefreshEnabled` | `true` | `true` or `false`; gates explicit Refresh reads |
| `autoCompactEnabled` | `true` | `true` or `false`; idle-only compaction between turns |
| `autoCompactTokenThreshold` | `250000` | integer `1000`–`2000000` |

Manual `/compact` and `bb thread compact <id>` remain available regardless of
`autoCompactEnabled`. When `autoCompactEnabled` is turned on, idle threads that
finish a turn above `autoCompactTokenThreshold` compact in place without
restarting `agy` and without injecting synthetic prompts.

## Usage mapping

Antigravity reports two model groups (`Gemini` and `Claude/GPT`), each with a
weekly bucket and a five-hour bucket
(`usedPercent = Math.round((1 - remaining_fraction) * 100)`):

- **Manual refresh only:** Passive reads (`refresh: false`) return the last
  cached observation or prompt you to click **Refresh** without spawning `agy`.
- **Sidebar usage card:** Abbreviates weekly windows to `7d · Gemini` and
  `7d · Claude/GPT` alongside `5h · Gemini` and `5h · Claude/GPT`.
- **Settings -> Provider usage:** Renders weekly windows with their model group
  (`Weekly · Gemini`, `Weekly · Claude/GPT`) alongside `5h · Gemini` and
  `5h · Claude/GPT`. Generic `bb settings usage` intentionally omits `agy` so
  passive `system/usage-limits` calls cannot bypass the manual refresh toggle
  and cooldown.

## Development

```sh
scripts/setup-hooks   # once per clone: turns on the repository Git hooks
npm run check         # runs every lint, type, security, complexity, build, and smoke check
npm run smoke         # subprocess, dialect, RPC, compaction, and SVG checks + live quota read
```

`scripts/check` and `.githooks/pre-push` require `gitleaks`, `semgrep`,
`osv-scanner`, `lizard`, `markdownlint-cli2`, `shellcheck`, and `shfmt` on
`PATH`. A missing tool blocks the check. Do not use `--no-verify`.

Commits are signed (`git commit -s -S`) and use Conventional Commits. See
[`AGENTS.md`](AGENTS.md) for contributor rules and [`SECURITY.md`](SECURITY.md)
for security boundaries and vulnerability reporting.

## License

[MIT](LICENSE). bb itself is also MIT-licensed.
