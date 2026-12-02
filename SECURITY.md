# Security Policy

## Supported versions

Development is trunk-based on `main`. Security fixes land on `main` and ship in
the next signed SemVer tag.

| Version | Supported |
| --- | --- |
| `main` / latest `0.4.x` tag | Yes |
| `< 0.4.0` | Upgrade to latest |

## Reporting a vulnerability

Do **not** open a public GitHub issue for suspected vulnerabilities, credential
leaks, or bypasses.

Report security findings privately through GitHub Private Vulnerability
Reporting:

- <https://github.com/sagmans/bb-plugin-agy/security/advisories/new>

Include reproduction steps, affected commit SHA or version tag, and impact.

## Security model and boundaries

- **Zero credential handling:** OAuth tokens, refresh tokens, account emails,
  and browser sign-in URLs stay inside the `agy` CLI credential store. This
  plugin invokes only unmodified `agy acp` and explicit manual
  `agy usage --json` (falling back once to `agy -p /usage --output-format json`
  on older `agy < 1.5.22`) — never extracting OAuth tokens or acting as a raw
  model proxy.
- **No background polling or synthetic turn loops:** Passive usage reads
  (`refresh: false`), `readAccount` health checks, and generic
  `system/usage-limits` calls never spawn `agy usage` or `agy -p /usage`.
  Explicit manual
  refreshes invoke the plugin's private host RPC only after enforcing a 5-minute
  cooldown and the `manualUsageRefreshEnabled` toggle. Idle-only
  auto-compaction runs between turns (default `250000` tokens) and never steers
  active turns or sends synthetic continuation prompts.
- **Strict Gemini-only host bridge:** `createGeminiOnlyProviderBridge` runs
  Gemini-only `model/list` discovery directly over `agy acp` (dropping
  `claude-*`, `gpt-*`, and other non-Gemini models before any
  `session/set_config_option` call) and hard-rejects non-Gemini `thread/*` and
  `turn/*` requests (`-32602`) before they reach `agy acp`, matching Google's
  ACP client allowlist. `presentModel` also retains a compliance warning as
  defense in depth.
- **Sanitized diagnostics:** Host subprocess failures log only structured
  operational metadata (`failureKind`, `exitCode`, `signal`, `elapsedMs`, and
  system error codes). Child `stderr` is never logged because CLI auth prompts
  can print OAuth URLs there.
- **Bounded subprocesses:** Every manual quota probe enforces a hard runtime
  deadline, a `1 MiB` stdio buffer ceiling, portable process-tree termination,
  and immediate stop on signed-out output across both `stdout` and `stderr`.
- **Fail-closed provider health:** Host `readAccount` checks local `agy`
  executable resolution without spawning remote usage probes and throws
  `AgyAccountProbeError("not_installed")` when missing.
- **No remote installer execution:** `maintenance.installation` stays `false`
  so BB never executes unpinned remote shell scripts; `installUrl` directs users
  to manual CLI installation from official documentation.
- **Supply-chain gates:** `.npmrc` enforces `save-exact=true`,
  `ignore-scripts=true`, and `min-release-age=7`. Local `scripts/check` and
  `.githooks/pre-push` fail closed on `gitleaks`, `semgrep`, `osv-scanner`,
  `npm audit`, `lizard`, `jscpd`, and commit/tag signature verification.
