---
name: agy-provider
description: Configure Antigravity (agy) provider settings, manual quota refresh, and opt-in idle compaction.
---

# Antigravity (`agy`) provider

The `agy` plugin runs Google Antigravity (`agy acp`) as an interactive BB agent
provider with manual-only quota refresh, third-party model compliance notices,
and opt-in idle-only auto-compaction.

## Settings

Configure settings in **Settings -> Installed plugins -> Antigravity** or via
the CLI:

```sh
bb plugin config agy
bb plugin config agy set manualUsageRefreshEnabled true
bb plugin config agy set autoCompactEnabled false
bb plugin config agy set autoCompactTokenThreshold 250000
```

| Setting | Type | Default | Constraints |
| --- | --- | --- | --- |
| `manualUsageRefreshEnabled` | boolean | `true` | Gates explicit Refresh reads (`agy -p /usage`) |
| `autoCompactEnabled` | boolean | `false` | Opt-in idle-only compaction between turns |
| `autoCompactTokenThreshold` | integer | `250000` | Whole tokens in `[1000, 2000000]` |

## Operational and compliance boundaries

- **Interactive Gemini sessions:** Prefer `gemini-*` models in bb. Non-Gemini
  models carry a picker warning because Google ACP docs restrict third-party
  models to JetBrains, Android Studio, Zed, and Xcode. Do not drive consumer
  `agy` logins from autonomous orchestrators or cross-agent wrappers.
- **Manual-only quota checks:** Passive UI loads and provider health checks
  never spawn `agy -p /usage`. Clicking **Refresh** triggers a quota read only
  when `manualUsageRefreshEnabled` is `true`, with a 5-minute cooldown after a
  successful read.
- **Opt-in idle compaction only:** Active turns are never steered and zero
  synthetic continuation prompts are sent. When `autoCompactEnabled` is `true`,
  completed idle threads above `autoCompactTokenThreshold` compact in place
  without restarting `agy`.
- **Manual compaction:** `/compact` and `bb thread compact <id>` remain
  available regardless of `autoCompactEnabled`.
