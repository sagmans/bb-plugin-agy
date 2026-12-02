/**
 * Exercises `agy usage --json` primary invocation, one-shot `< 1.5.22` legacy
 * `-p /usage` fallback, non-subcommand no-fallback guards, and combined timeout
 * enforcement through a portable mock CLI shim.
 */

import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_LEGACY_USAGE_ARGS, AGY_USAGE_ARGS } from "../src/constants.ts";
import {
  GENERIC_USAGE_FAILURE_MESSAGE,
  readAgyUsage,
  TIMED_OUT_USAGE_MESSAGE,
} from "../src/usage.ts";
import type { ExpectFn } from "./smoke-rpc-scenarios.ts";
import {
  FAST_SIGNED_OUT_LIMIT_MS,
  MOCK_USAGE_ENV,
  MOCK_USAGE_MODES,
  type MockUsageMode,
  SUBPROCESS_DEADLINE_MS,
} from "./smoke-usage-fixtures.ts";

/**
 * Paired with `SLOW_PRIMARY_DELAY_MS` (`450 ms`), separates shared-budget
 * timeout enforcement (`~1,100 ms`) from an unshared double timeout (`>= 1,550 ms`)
 * with ample margin for cold startup and Windows `taskkill.exe` teardown.
 */
const COMBINED_TIMEOUT_MS = 1_100 as const;
const COMBINED_TIMEOUT_UPPER_BOUND_MS = 1_500 as const;

const TEMP_DIR_PREFIX = "agy-usage-smoke-" as const;
const EXECUTABLE_FILE_MODE = 0o700 as const;
const UTF8_ENCODING = "utf8" as const;
const WIN32_PLATFORM = "win32" as const;
const POSIX_SHIM_NAME = "mock-agy" as const;
const WIN32_SHIM_NAME = "mock-agy.cmd" as const;
const POSIX_SHIM_BODY =
  `#!/bin/sh\nexec "$${MOCK_USAGE_ENV.nodeBin}" "$${MOCK_USAGE_ENV.mockCli}" "$@"\n` as const;
const WIN32_SHIM_BODY =
  `@echo off\r\n"%${MOCK_USAGE_ENV.nodeBin}%" "%${MOCK_USAGE_ENV.mockCli}%" %*\r\n` as const;
const MOCK_USAGE_CLI_PATH = fileURLToPath(
  new URL("./mock-usage-cli.ts", import.meta.url),
);

const SINGLE_PRIMARY_CALL = JSON.stringify([AGY_USAGE_ARGS]);
const PRIMARY_THEN_LEGACY_CALLS = JSON.stringify([
  AGY_USAGE_ARGS,
  AGY_LEGACY_USAGE_ARGS,
]);

type MockCliRun = {
  readonly result: Awaited<ReturnType<typeof readAgyUsage>>;
  readonly invocations: readonly string[][];
  readonly elapsedMs: number;
};

type MockCliInvoker = (
  mode: MockUsageMode,
  timeoutMs?: number,
) => Promise<MockCliRun>;

/** Writes the portable mock-CLI launcher in `tempDir` and returns a typed invoker closure. */
async function createMockUsageInvoker(
  tempDir: string,
  successFixture: string,
): Promise<MockCliInvoker> {
  const isWin = process.platform === WIN32_PLATFORM;
  const shimPath = path.join(
    tempDir,
    isWin ? WIN32_SHIM_NAME : POSIX_SHIM_NAME,
  );
  await writeFile(
    shimPath,
    isWin ? WIN32_SHIM_BODY : POSIX_SHIM_BODY,
    UTF8_ENCODING,
  );
  if (!isWin) {
    await chmod(shimPath, EXECUTABLE_FILE_MODE);
  }

  return async (
    mode: MockUsageMode,
    timeoutMs: number = SUBPROCESS_DEADLINE_MS,
  ): Promise<MockCliRun> => {
    const logPath = path.join(tempDir, `${mode}.json`);
    const startedAt = performance.now();
    const result = await readAgyUsage(
      shimPath,
      {
        ...process.env,
        [MOCK_USAGE_ENV.nodeBin]: process.execPath,
        [MOCK_USAGE_ENV.mockCli]: MOCK_USAGE_CLI_PATH,
        [MOCK_USAGE_ENV.mode]: mode,
        [MOCK_USAGE_ENV.logPath]: logPath,
        [MOCK_USAGE_ENV.payload]: successFixture,
      },
      { timeoutMs },
    );
    const invocations = JSON.parse(
      await readFile(logPath, UTF8_ENCODING),
    ) as string[][];
    return {
      result,
      invocations,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  };
}

/** Verifies primary `usage --json` signed-out handling and `< 1.5.22` fallback success/auth flows. */
async function verifyFallbackOutcomes(
  invoke: MockCliInvoker,
  expect: ExpectFn,
): Promise<void> {
  const signedOut = await invoke(MOCK_USAGE_MODES.usageSignedOut);
  expect(
    "subprocess-usage-subcommand-signed-out",
    signedOut.result.supported &&
      signedOut.result.usage.status === "unauthenticated" &&
      JSON.stringify(signedOut.invocations) === SINGLE_PRIMARY_CALL,
    signedOut,
  );

  const legacyOk = await invoke(MOCK_USAGE_MODES.legacyOk);
  expect(
    "subprocess-legacy-fallback-success",
    legacyOk.result.supported &&
      legacyOk.result.usage.status === "ok" &&
      JSON.stringify(legacyOk.invocations) === PRIMARY_THEN_LEGACY_CALLS,
    legacyOk,
  );

  const legacyAuth = await invoke(MOCK_USAGE_MODES.legacyUnknownFlagAuthStderr);
  expect(
    "subprocess-legacy-fallback-unknown-flag-auth-stderr",
    legacyAuth.result.supported &&
      legacyAuth.result.usage.status === "unauthenticated" &&
      legacyAuth.elapsedMs < FAST_SIGNED_OUT_LIMIT_MS &&
      JSON.stringify(legacyAuth.invocations) === PRIMARY_THEN_LEGACY_CALLS,
    legacyAuth,
  );
}

/** Verifies non-subcommand errors skip fallback and combined fallback respects one timeout budget. */
async function verifyFallbackGuards(
  invoke: MockCliInvoker,
  expect: ExpectFn,
): Promise<void> {
  const noFallbackRuns = await Promise.all([
    invoke(MOCK_USAGE_MODES.runtimeExitOne),
    invoke(MOCK_USAGE_MODES.exitTwoUnrelated),
    invoke(MOCK_USAGE_MODES.exitTwoWithStdout),
  ]);
  const allSkippedFallback = noFallbackRuns.every(
    (run) =>
      run.result.supported &&
      run.result.usage.status === "error" &&
      run.result.usage.message === GENERIC_USAGE_FAILURE_MESSAGE &&
      JSON.stringify(run.invocations) === SINGLE_PRIMARY_CALL,
  );
  expect(
    "subprocess-no-fallback-on-non-subcommand-errors",
    allSkippedFallback,
    noFallbackRuns,
  );

  const combinedTimeout = await invoke(
    MOCK_USAGE_MODES.legacyCombinedTimeout,
    COMBINED_TIMEOUT_MS,
  );
  expect(
    "subprocess-legacy-fallback-combined-timeout",
    combinedTimeout.result.supported &&
      combinedTimeout.result.usage.status === "error" &&
      combinedTimeout.result.usage.message === TIMED_OUT_USAGE_MESSAGE &&
      combinedTimeout.elapsedMs < COMBINED_TIMEOUT_UPPER_BOUND_MS &&
      JSON.stringify(combinedTimeout.invocations) === PRIMARY_THEN_LEGACY_CALLS,
    combinedTimeout,
  );
}

/** Runs portable mock-CLI fallback, signed-out, no-fallback, and combined-timeout scenarios. */
export async function runUsageFallbackScenarios(
  expect: ExpectFn,
  successFixture: string,
): Promise<void> {
  const tempDir = await mkdtemp(path.join(tmpdir(), TEMP_DIR_PREFIX));
  try {
    const invoke = await createMockUsageInvoker(tempDir, successFixture);
    await verifyFallbackOutcomes(invoke, expect);
    await verifyFallbackGuards(invoke, expect);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
