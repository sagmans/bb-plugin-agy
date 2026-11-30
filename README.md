# bb-plugin-agy

A [bb](https://github.com/get-bb/bb) plugin that runs Google Antigravity
(`agy`) as a first-class interactive ACP agent provider. It surfaces on-demand
host quota in **Provider usage**, warns on restricted third-party models in the
model picker, and offers opt-in idle-only auto-compaction without synthetic
continuation loops.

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

- **Interactive ACP use only:** `bb-plugin-agy` launches the unmodified local
  `agy acp` binary over stdio for human-driven interactive threads. Google's
  ACP documentation (<https://antigravity.google/docs/ide/extensions/acp>)
  documents launching `agy acp` from ACP clients, while Google's Terms of
  Service (<https://antigravity.google/terms>) contain a broad third-party
  client restriction. Never drive a consumer `agy` login from autonomous
  multi-agent orchestrators, background loops, or cross-agent wrappers. For
  strict enterprise or third-party automation isolation, use Google AI Studio
  (`GEMINI_API_KEY`) or Vertex AI / Gemini Enterprise.
- **Gemini models recommended:** Google's ACP documentation restricts
  third-party models (`claude-*`, `gpt-*`) to JetBrains, Android Studio, Zed,
  and Xcode. Non-Gemini entries remain labeled with a compliance warning in the
  picker; use Gemini models in bb.
- **No background polling:** Passive UI loads and provider health checks never
  spawn `agy -p /usage`. Quota is fetched only when you click **Refresh**, with
  a 5-minute cooldown after a successful read.
- **No synthetic continuation loops:** Automatic compaction defaults to off and
  never steers active turns or sends synthetic continuation prompts.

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
  `src/auto-compact-events.ts`, `src/auto-compact-idle-read.ts`**: Opt-in
  between-turn idle compaction with epoch TOCTOU guards, bounded LRU watermarks,
  and zero synthetic `threads.send` calls.
- **`app.tsx`, `src/icon-spec.ts`, `icons/*.svg`**: Mounts the SVG icon on
  `app.slots.experimental_providerIcon` and `app.experimental_icons`.
- **`host.ts`, `src/dialect.ts`**: Registers the `agy` ACP dialect with
  non-spawning `readAccount` executable checks, `presentModel` compliance
  warnings on non-Gemini models, and a private host RPC for manual quota reads
  so generic `system/usage-limits` callers cannot bypass `UsageSource`.
- **`src/usage.ts`, `src/usage-exec.ts`**: Spawns
  `agy -p /usage --output-format json` on explicit manual refresh with GUI
  `PATH` fallbacks, immediate stop on signed-out OAuth output, and typed
  failure classification.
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
bb plugin config agy set autoCompactEnabled false
bb plugin config agy set autoCompactTokenThreshold 250000
```

| Setting | Default | Range / Behavior |
| --- | --- | --- |
| `manualUsageRefreshEnabled` | `true` | `true` or `false`; gates explicit Refresh reads |
| `autoCompactEnabled` | `false` | `true` or `false`; opt-in idle-only compaction |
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
