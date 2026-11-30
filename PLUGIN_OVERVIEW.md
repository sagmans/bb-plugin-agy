Start and compact Google Antigravity (`agy`) threads interactively inside bb
with native composer controls, reasoning effort selection, native skill
typeahead, manual quota refresh, and opt-in idle compaction.

## What you get

- **First-class interactive ACP provider (`agy`):** Select Gemini models and
  reasoning effort levels (`low`, `medium`, `high`, `xhigh`, `max`), or run
  `/compact` and `bb thread compact` on long sessions. Non-Gemini third-party
  models display a compliance notice in the picker.
- **Opt-in idle-only auto-compaction:** Defaults to off so zero automated
  compaction calls run unless you enable `autoCompactEnabled`. When enabled,
  idle threads above `autoCompactTokenThreshold` (default `250000`) compact in
  place between turns with zero synthetic continuation prompts.
- **Manual-only quota windows:** Click **Refresh** in **Provider usage** or the
  sidebar card to fetch `Gemini` and `Claude/GPT` weekly and five-hour quota
  bars (`7d · …`, `5h · …`) with a 5-minute cooldown. Passive background polling
  and generic `system/usage-limits` probes are disabled.
- **Consistent provider icon:** Renders across sidebar thread rows, composer
  pickers, thread headers, **Settings -> Providers**, **Settings -> Installed
  plugins**, and both **Provider usage** surfaces.

## How it works

Threads run through BB's ACP provider bridge over unmodified `agy acp` stdio on
the selected machine. Health checks verify local `agy` binary presence without
spawning remote usage checks. Explicit manual quota refreshes invoke
`agy -p /usage --output-format json` locally on that host so credentials stay
inside your `agy` CLI login and are never read or stored by the plugin.

## Compliance notes

- Intended for interactive, human-driven threads in bb; do not drive consumer
  `agy` logins from autonomous orchestrators or cross-agent wrappers.
- Google's ACP documentation restricts third-party models (`claude-*`, `gpt-*`)
  to JetBrains, Android Studio, Zed, and Xcode. Prefer Gemini models in bb.
- Review <https://antigravity.google/terms> and
  <https://antigravity.google/docs/ide/extensions/acp>; use Google AI Studio or
  Vertex AI when strict third-party client isolation is required.

## Requirements

- A signed-in `agy` CLI installation on the machine hosting your threads
  (`agy acp --login`; install instructions at
  <https://antigravity.google/docs>).
- Active Google Antigravity account access for interactive model execution and
  manual quota reporting.
