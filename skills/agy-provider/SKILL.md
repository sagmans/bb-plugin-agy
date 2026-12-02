---
name: agy-provider
description: Configure Antigravity (agy) provider settings, Gemini-only models, manual quota refresh, and 250K idle compaction.
---

# Antigravity (`agy`) provider

The `agy` plugin runs Google Antigravity (`agy acp`) as a Gemini-only BB agent
provider with `gemini-4-neon` defaulting to `xhigh` reasoning effort,
manual-only quota refresh, and idle-only auto-compaction at 250K tokens.

## Settings

Configure settings in **Settings -> Installed plugins -> Antigravity** or via
the CLI:

```sh
bb plugin config agy
bb plugin config agy set manualUsageRefreshEnabled true
bb plugin config agy set autoCompactEnabled true
bb plugin config agy set autoCompactTokenThreshold 250000
```

| Setting | Type | Default | Constraints |
| --- | --- | --- | --- |
| `manualUsageRefreshEnabled` | boolean | `true` | Gates explicit Refresh reads (`agy usage --json`) |
| `autoCompactEnabled` | boolean | `true` | Idle-only compaction between turns |
| `autoCompactTokenThreshold` | integer | `250000` | Whole tokens in `[1000, 2000000]` |

## Operational and compliance boundaries

- **Strict Gemini-only models:** Non-Gemini models (`claude-*`, `gpt-*`) are
  filtered from the catalog and rejected at the host bridge because Google ACP
  docs restrict third-party models to JetBrains, Android Studio, Zed, and
  Xcode. Use first-party Gemini models (`gemini-4-neon`, etc.) in bb.
- **Permitted ACP and subagent use:** Running unmodified `agy acp` in bb or
  calling it as a subagent/tool from another harness is permitted under
  Google's updated Antigravity Terms of Service. Never extract OAuth tokens,
  proxy raw model calls, or pool accounts across users.
- **Manual-only quota checks:** Passive UI loads and provider health checks
  never spawn `agy usage` (or legacy `agy -p /usage`). Clicking **Refresh**
  triggers a quota read only
  when `manualUsageRefreshEnabled` is `true`, with a 5-minute cooldown after a
  successful read.
- **Idle-only compaction:** Active turns are never steered and zero synthetic
  continuation prompts are sent. When `autoCompactEnabled` is `true`, completed
  idle threads above `autoCompactTokenThreshold` compact in place without
  restarting `agy`.
- **Manual compaction:** `/compact` and `bb thread compact <id>` remain
  available regardless of `autoCompactEnabled`.
