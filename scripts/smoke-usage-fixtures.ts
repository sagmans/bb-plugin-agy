/**
 * Dependency-free mock CLI protocol and auth-probe fixture constants shared by
 * `smoke-usage.ts`, `smoke-usage-fallback.ts`, and `mock-usage-cli.ts` so
 * spawned mock child processes never transitively load `zod` or the BB SDK.
 */

/** Environment keys shared between the smoke runner and `mock-usage-cli.ts`. */
export const MOCK_USAGE_ENV = {
  nodeBin: "SMOKE_NODE_BIN",
  mockCli: "SMOKE_MOCK_CLI",
  mode: "SMOKE_USAGE_MODE",
  logPath: "SMOKE_USAGE_LOG",
  payload: "SMOKE_USAGE_PAYLOAD",
} as const;

/** Typed behavior modes shared so runner and mock CLI cannot drift silently. */
export const MOCK_USAGE_MODES = {
  usageSignedOut: "usage-signed-out",
  legacyOk: "legacy-ok",
  legacyUnknownFlagAuthStderr: "legacy-unknown-flag-auth-stderr",
  runtimeExitOne: "runtime-exit-1",
  exitTwoUnrelated: "exit-2-unrelated",
  exitTwoWithStdout: "exit-2-with-stdout",
  legacyCombinedTimeout: "legacy-combined-timeout",
} as const;

export type MockUsageMode =
  (typeof MOCK_USAGE_MODES)[keyof typeof MOCK_USAGE_MODES];

/** Shared auth stderr chunks kept in one owner so split-chunk and full fixtures stay aligned. */
export const AUTH_STDERR_PART_ONE = "Authentication " as const;
export const AUTH_STDERR_PART_TWO =
  "required. Please visit the URL to log in:\n  https://example.invalid\n" as const;
export const SIGNED_OUT_FIXTURE =
  `${AUTH_STDERR_PART_ONE}${AUTH_STDERR_PART_TWO}` as const;
export const USAGE_SIGN_IN_STDERR_FIXTURE =
  "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n" as const;

/** Shared subprocess timing budgets reused across direct and mock-CLI smoke runs. */
export const SPLIT_CHUNK_DELAY_MS = 15 as const;
export const HANG_DELAY_MS = 30_000 as const;
export const FAST_SIGNED_OUT_LIMIT_MS = 2_500 as const;
export const SUBPROCESS_DEADLINE_MS = 5_000 as const;

/**
 * Primary delay paired with `COMBINED_TIMEOUT_MS` (`1,100 ms`) so shared-budget
 * enforcement stays clearly separated from an unshared double timeout (`>= 1,550 ms`).
 */
export const SLOW_PRIMARY_DELAY_MS = 450 as const;
