Start and compact Google Antigravity (`agy`) Gemini threads inside bb with
native composer controls, `xhigh` default reasoning on `gemini-4-neon`, native
skill typeahead, manual quota refresh, and 250K idle-only auto-compaction.

## What you get

- **Gemini-only ACP provider (`agy`):** Select first-party Gemini models and
  reasoning effort levels (`low`, `medium`, `high`, `xhigh`, `max`, defaulting
  `gemini-4-neon` to `xhigh`), or run `/compact` and `bb thread compact` on
  long sessions. Non-Gemini third-party models (`claude-*`, `gpt-*`) are hidden
  from the catalog and rejected at the host bridge.
- **Idle-only 250K auto-compaction:** Enabled by default between turns once an
  idle thread exceeds `autoCompactTokenThreshold` (`250000`), compacting in
  place without restarting `agy`, steering active turns, or sending synthetic
  continuation prompts. Can be disabled via `autoCompactEnabled`.
- **Manual-only quota windows:** Click **Refresh** in **Provider usage** or the
  sidebar card to fetch `Gemini` and `Claude/GPT` weekly and five-hour quota
  bars (`7d · …`, `5h · …`) with a 5-minute cooldown. Passive background polling
  and generic `system/usage-limits` probes are disabled.
- **Consistent provider icon:** Renders across sidebar thread rows, composer
  pickers, thread headers, **Settings -> Providers**, **Settings -> Installed
  plugins**, and both **Provider usage** surfaces.

## How it works

Threads run through BB's ACP provider bridge over unmodified `agy acp` stdio on
the selected machine, wrapped by a strict Gemini-only host filter. Health
checks verify local `agy` binary presence without spawning remote usage checks.
Explicit manual quota refreshes invoke `agy usage --json` (falling back to
`agy -p /usage --output-format json` on older CLIs) locally on that host so
credentials stay inside your `agy` CLI login and are never read or stored by
the plugin.

## Compliance notes

- Google's updated Terms of Service (<https://antigravity.google/terms>) permit
  wrapping the unmodified `agy` harness via ACP, calling it as a tool/subagent
  from another harness, and running headless `agy -p`, with enforcement scoped
  to Antigravity access. Never extract OAuth tokens outside `agy`, run raw
  model proxies, or pool/share entitlements.
- Google's ACP documentation (<https://antigravity.google/docs/ide/extensions/acp>)
  restricts third-party models (`claude-*`, `gpt-*`) to JetBrains, Android
  Studio, Zed, and Xcode; this plugin enforces Gemini-only models in bb.

## Requirements

- A signed-in `agy` CLI installation on the machine hosting your threads
  (`agy acp --login`; install instructions at
  <https://antigravity.google/docs>).
- Active Google Antigravity account access for interactive model execution and
  manual quota reporting.
