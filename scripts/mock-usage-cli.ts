/**
 * Standalone mock `agy` CLI invoked by `smoke-usage-fallback.ts` to verify
 * `agy usage --json` signed-out handling, one-shot `< 1.5.22` legacy `-p /usage`
 * fallback, no-fallback guards, and combined timeout enforcement across real
 * portable child processes without touching user credentials or loading SDK deps.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AGY_LEGACY_USAGE_ARGS, AGY_USAGE_ARGS } from "../src/constants.ts";
import {
  AUTH_STDERR_PART_ONE,
  AUTH_STDERR_PART_TWO,
  HANG_DELAY_MS,
  MOCK_USAGE_ENV,
  MOCK_USAGE_MODES,
  type MockUsageMode,
  SLOW_PRIMARY_DELAY_MS,
  SPLIT_CHUNK_DELAY_MS,
  USAGE_SIGN_IN_STDERR_FIXTURE,
} from "./smoke-usage-fixtures.ts";

const ARGV_START_INDEX = 2 as const;
const UTF8_ENCODING = "utf8" as const;
const SUCCESS_EXIT = 0 as const;
const RUNTIME_ERROR_EXIT = 1 as const;
const CLI_USAGE_ERROR_EXIT = 2 as const;
const UNEXPECTED_ARGS_EXIT = 99 as const;

const UNEXPECTED_USAGE_ARG_STDERR =
  'Error: unexpected argument "usage".\nPrompts are read only from -p/--print, -i/--prompt-interactive, or stdin, so this argument would have been ignored.\n' as const;
const UNKNOWN_JSON_FLAG_STDERR =
  "flags provided but not defined: -json\nUsage of agy:\n" as const;
const RUNTIME_ERROR_STDERR = "Error: backend unavailable\n" as const;
const UNRELATED_EXIT_TWO_STDERR = "Error: invalid configuration\n" as const;
const PARTIAL_STDOUT_PREFIX = "partial-output\n" as const;

type InvocationKind = "primary" | "legacy";

interface ModeSpec {
  readonly primary: () => void;
  readonly legacy?: () => void;
}

/** Validates received argv against production CLI constants so drift fails smoke runs immediately. */
function classifyInvocation(
  argv: readonly string[],
): InvocationKind | "unexpected" {
  const matches = (expected: readonly string[]) =>
    argv.length === expected.length &&
    argv.every((arg, index) => arg === expected[index]);
  if (matches(AGY_USAGE_ARGS)) {
    return "primary";
  }
  if (matches(AGY_LEGACY_USAGE_ARGS)) {
    return "legacy";
  }
  return "unexpected";
}

/** Persists every received argv vector so smoke assertions verify exact spawn counts and order. */
function recordInvocation(argv: readonly string[]): void {
  const logPath = process.env[MOCK_USAGE_ENV.logPath];
  if (logPath === undefined || logPath === "") {
    return;
  }
  const existing = existsSync(logPath)
    ? (JSON.parse(readFileSync(logPath, UTF8_ENCODING)) as string[][])
    : [];
  existing.push([...argv]);
  writeFileSync(logPath, JSON.stringify(existing), UTF8_ENCODING);
}

/** Exits cleanly with stderr diagnostics so buffered pipe data flushes on all platforms. */
function failWithStderr(stderr: string, exitCode: number): void {
  process.stderr.write(stderr);
  process.exitCode = exitCode;
}

/**
 * Two-slot dispatch makes no-fallback modes fail closed on unexpected legacy
 * invocations by construction (omitting `legacy`) without repeated branch guards.
 */
const MODE_SPECS: Readonly<Record<MockUsageMode, ModeSpec>> = {
  [MOCK_USAGE_MODES.usageSignedOut]: {
    primary: () =>
      failWithStderr(USAGE_SIGN_IN_STDERR_FIXTURE, RUNTIME_ERROR_EXIT),
  },
  [MOCK_USAGE_MODES.legacyOk]: {
    primary: () =>
      failWithStderr(UNEXPECTED_USAGE_ARG_STDERR, CLI_USAGE_ERROR_EXIT),
    legacy: () => {
      process.stdout.write(process.env[MOCK_USAGE_ENV.payload] ?? "");
      process.exitCode = SUCCESS_EXIT;
    },
  },
  [MOCK_USAGE_MODES.legacyUnknownFlagAuthStderr]: {
    primary: () =>
      failWithStderr(UNKNOWN_JSON_FLAG_STDERR, CLI_USAGE_ERROR_EXIT),
    legacy: () => {
      process.stderr.write(AUTH_STDERR_PART_ONE);
      setTimeout(() => {
        process.stderr.write(AUTH_STDERR_PART_TWO);
      }, SPLIT_CHUNK_DELAY_MS);
      setTimeout(() => {}, HANG_DELAY_MS);
    },
  },
  [MOCK_USAGE_MODES.runtimeExitOne]: {
    primary: () => failWithStderr(RUNTIME_ERROR_STDERR, RUNTIME_ERROR_EXIT),
  },
  [MOCK_USAGE_MODES.exitTwoUnrelated]: {
    primary: () =>
      failWithStderr(UNRELATED_EXIT_TWO_STDERR, CLI_USAGE_ERROR_EXIT),
  },
  [MOCK_USAGE_MODES.exitTwoWithStdout]: {
    primary: () => {
      process.stdout.write(PARTIAL_STDOUT_PREFIX);
      failWithStderr(UNEXPECTED_USAGE_ARG_STDERR, CLI_USAGE_ERROR_EXIT);
    },
  },
  [MOCK_USAGE_MODES.legacyCombinedTimeout]: {
    primary: () => {
      setTimeout(() => {
        failWithStderr(UNEXPECTED_USAGE_ARG_STDERR, CLI_USAGE_ERROR_EXIT);
      }, SLOW_PRIMARY_DELAY_MS);
    },
    legacy: () => {
      setTimeout(() => {}, HANG_DELAY_MS);
    },
  },
};

/** Narrows the environment string against known modes so typos fail loudly with exit 99. */
function isMockUsageMode(value: string): value is MockUsageMode {
  return Object.hasOwn(MODE_SPECS, value);
}

const argv = process.argv.slice(ARGV_START_INDEX);
const mode = process.env[MOCK_USAGE_ENV.mode] ?? "";
recordInvocation(argv);

const invocation = classifyInvocation(argv);
const handler =
  invocation !== "unexpected" && isMockUsageMode(mode)
    ? MODE_SPECS[mode][invocation]
    : undefined;
if (handler === undefined) {
  process.exitCode = UNEXPECTED_ARGS_EXIT;
} else {
  handler();
}
