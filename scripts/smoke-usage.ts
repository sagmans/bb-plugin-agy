/**
 * Exercises live GUI-PATH quota probing, parser edge cases, portable subprocess
 * failure kinds (`not-installed`, fast signed-out exit on stdout and stderr,
 * `agy usage --json` + one-shot `< 1.5.22` fallback, timeout, external
 * `SIGTERM`, and multi-chunk output cap), plus dialect, server `UsageSource`,
 * compaction, and SVG parity scenarios so regressions fail deterministically.
 */

import { AGY_COMMAND, USER_RELATIVE_BIN_DIRS } from "../src/constants.ts";
import {
  GENERIC_USAGE_FAILURE_MESSAGE,
  OVERSIZED_USAGE_MESSAGE,
  parseAgyUsage,
  readAgyUsage,
  TIMED_OUT_USAGE_MESSAGE,
} from "../src/usage.ts";
import { buildPortableCliEnv } from "../src/usage-exec.ts";
import type { ExpectFn } from "./smoke-rpc-scenarios.ts";
import { runComponentSmokeScenarios } from "./smoke-scenarios.ts";
import { runUsageFallbackScenarios } from "./smoke-usage-fallback.ts";
import {
  AUTH_STDERR_PART_ONE,
  AUTH_STDERR_PART_TWO,
  FAST_SIGNED_OUT_LIMIT_MS,
  HANG_DELAY_MS,
  SIGNED_OUT_FIXTURE,
  SPLIT_CHUNK_DELAY_MS,
  SUBPROCESS_DEADLINE_MS,
  USAGE_SIGN_IN_STDERR_FIXTURE,
} from "./smoke-usage-fixtures.ts";

const CLI_ARG_INDEX = 2 as const;
const JSON_INDENT = 2 as const;
const FAILURE_EXIT_CODE = 1 as const;
const MINIMAL_GUI_PATH = "/usr/bin:/bin" as const;
const MISSING_BINARY_NAME = "agy-missing-binary-smoke-probe" as const;
const SHORT_TIMEOUT_MS = 120 as const;
const SMALL_MAX_BUFFER_BYTES = 256 as const;
const GARBAGE_FIXTURE = "not json" as const;
const BENIGN_STDERR_FIXTURE = "Warning: benign diagnostic notice\n" as const;
const FAILED_STATUS_FIXTURE = JSON.stringify({
  status: "FAILURE",
  command: { data: { groups: [] } },
});

/** Mirrors the real `agy usage --json` and `-p /usage --output-format json` shape across both groups. */
const SUCCESS_FIXTURE = JSON.stringify({
  status: "SUCCESS",
  command: {
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "g5",
              name: "5h",
              window: "5h",
              remaining_fraction: 0.95,
              reset_time: "2030-01-01T05:00:00Z",
            },
            {
              id: "gw",
              name: "weekly",
              window: "weekly",
              remaining_fraction: 0.99,
              reset_time: "2030-01-07T00:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "c5",
              name: "5h",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2030-01-01T05:00:00Z",
            },
            {
              id: "cw",
              name: "weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "2030-01-07T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const EXPECTED_SUCCESS_WINDOWS = [
  { label: "Weekly · Gemini", usedPercent: 1 },
  { label: "5 hours · Gemini", usedPercent: 5 },
  { label: "Weekly · Claude/GPT", usedPercent: 0 },
  { label: "5 hours · Claude/GPT", usedPercent: 100 },
] as const;

/** Offline parser matrix verifying signed-out markers, benign stderr, and malformed payloads. */
const PARSER_SCENARIOS = [
  {
    name: "signed-out",
    stdout: SIGNED_OUT_FIXTURE,
    stderr: "",
    expectedStatus: "unauthenticated",
  },
  {
    name: "signed-out-stderr-auth-required",
    stdout: "",
    stderr: SIGNED_OUT_FIXTURE,
    expectedStatus: "unauthenticated",
  },
  {
    name: "signed-out-stderr-usage-sign-in",
    stdout: "",
    stderr: USAGE_SIGN_IN_STDERR_FIXTURE,
    expectedStatus: "unauthenticated",
  },
  {
    name: "garbage",
    stdout: GARBAGE_FIXTURE,
    stderr: "",
    expectedStatus: "error",
  },
  {
    name: "failed-status",
    stdout: FAILED_STATUS_FIXTURE,
    stderr: "",
    expectedStatus: "error",
  },
  {
    name: "success",
    stdout: SUCCESS_FIXTURE,
    stderr: "",
    expectedStatus: "ok",
  },
  {
    name: "success-with-benign-stderr",
    stdout: SUCCESS_FIXTURE,
    stderr: BENIGN_STDERR_FIXTURE,
    expectedStatus: "ok",
  },
] as const;

const STDOUT_AUTH_SCRIPT = `process.stdout.write(${JSON.stringify(SIGNED_OUT_FIXTURE)}); setTimeout(() => {}, ${HANG_DELAY_MS});`;
const STDERR_AUTH_SCRIPT = `process.stderr.write(${JSON.stringify(AUTH_STDERR_PART_ONE)}); setTimeout(() => process.stderr.write(${JSON.stringify(AUTH_STDERR_PART_TWO)}), ${SPLIT_CHUNK_DELAY_MS}); setTimeout(() => {}, ${HANG_DELAY_MS});`;
const SPLIT_STREAM_SCRIPT = `process.stdout.write(${JSON.stringify(AUTH_STDERR_PART_ONE)}); process.stderr.write(${JSON.stringify(AUTH_STDERR_PART_TWO)});`;

/** Verifies a hanging child emitting an auth marker on stdout or stderr terminates well before timeout. */
async function expectEarlyAuthStop(
  name: string,
  script: string,
  expect: ExpectFn,
): Promise<void> {
  const startedAt = performance.now();
  const result = await readAgyUsage(process.execPath, process.env, {
    args: ["-e", script],
    timeoutMs: SUBPROCESS_DEADLINE_MS,
  });
  const elapsedMs = Math.round(performance.now() - startedAt);
  expect(
    name,
    result.supported &&
      result.usage.status === "unauthenticated" &&
      elapsedMs < FAST_SIGNED_OUT_LIMIT_MS,
    { result, elapsedMs },
  );
}

/** Exercises real child-process failure classifications via portable spawning. */
async function runSubprocessScenarios(
  minimalGuiEnv: NodeJS.ProcessEnv,
  expect: ExpectFn,
): Promise<void> {
  const missingResult = await readAgyUsage(MISSING_BINARY_NAME, minimalGuiEnv);
  expect(
    "subprocess-not-installed",
    missingResult.supported && missingResult.usage.status === "not_installed",
    missingResult,
  );

  await expectEarlyAuthStop(
    "subprocess-signed-out-early-exit",
    STDOUT_AUTH_SCRIPT,
    expect,
  );
  await expectEarlyAuthStop(
    "subprocess-signed-out-stderr-early-exit",
    STDERR_AUTH_SCRIPT,
    expect,
  );

  const splitStreamResult = await readAgyUsage(process.execPath, process.env, {
    args: ["-e", SPLIT_STREAM_SCRIPT],
    timeoutMs: SUBPROCESS_DEADLINE_MS,
  });
  expect(
    "subprocess-split-stream-no-false-auth",
    splitStreamResult.supported && splitStreamResult.usage.status === "error",
    splitStreamResult,
  );

  const timedOutResult = await readAgyUsage(process.execPath, process.env, {
    args: ["-e", "setTimeout(() => {}, 10000);"],
    timeoutMs: SHORT_TIMEOUT_MS,
  });
  expect(
    "subprocess-timeout",
    timedOutResult.supported &&
      timedOutResult.usage.status === "error" &&
      timedOutResult.usage.message === TIMED_OUT_USAGE_MESSAGE,
    timedOutResult,
  );

  const externalSignalResult = await readAgyUsage(
    process.execPath,
    process.env,
    {
      args: ["-e", "process.kill(process.pid, 'SIGTERM');"],
      timeoutMs: SUBPROCESS_DEADLINE_MS,
    },
  );
  expect(
    "subprocess-external-sigterm",
    externalSignalResult.supported &&
      externalSignalResult.usage.status === "error" &&
      externalSignalResult.usage.message === GENERIC_USAGE_FAILURE_MESSAGE,
    externalSignalResult,
  );

  const oversizedStartedAt = performance.now();
  const oversizedResult = await readAgyUsage(process.execPath, process.env, {
    args: [
      "-e",
      "process.stdout.on('error', () => {}); for (let i = 0; i < 16; i += 1) { process.stdout.write('x'.repeat(256)); } setTimeout(() => {}, 2000);",
    ],
    maxBufferBytes: SMALL_MAX_BUFFER_BYTES,
    timeoutMs: SUBPROCESS_DEADLINE_MS,
  });
  const oversizedElapsedMs = Math.round(performance.now() - oversizedStartedAt);
  expect(
    "subprocess-max-buffer",
    oversizedResult.supported &&
      oversizedResult.usage.status === "error" &&
      oversizedResult.usage.message === OVERSIZED_USAGE_MESSAGE &&
      oversizedElapsedMs < FAST_SIGNED_OUT_LIMIT_MS,
    { result: oversizedResult, elapsedMs: oversizedElapsedMs },
  );
}

/** Runs live GUI-PATH verification followed by deterministic offline scenarios. */
async function main(): Promise<void> {
  const failures: string[] = [];
  const expect: ExpectFn = (name, passed, detail) => {
    console.log(JSON.stringify({ case: name, passed, detail }));
    if (!passed) {
      failures.push(name);
    }
  };

  const command = process.argv[CLI_ARG_INDEX] ?? AGY_COMMAND;
  const minimalGuiEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: MINIMAL_GUI_PATH,
  };
  const [firstUserBinDir] = USER_RELATIVE_BIN_DIRS;
  const liveStartedAt = performance.now();
  const liveResult = await readAgyUsage(command, minimalGuiEnv);
  console.log(
    JSON.stringify(
      {
        case: "live-minimal-gui-path",
        resolvedPathContainsUserBin: (
          buildPortableCliEnv(minimalGuiEnv).PATH ?? ""
        ).includes(firstUserBinDir ?? ""),
        elapsedMs: Math.round(performance.now() - liveStartedAt),
        result: liveResult,
      },
      null,
      JSON_INDENT,
    ),
  );

  for (const { name, stdout, stderr, expectedStatus } of PARSER_SCENARIOS) {
    const result = parseAgyUsage(stdout, stderr);
    const status = result.supported ? result.usage.status : "unsupported";
    expect(name, status === expectedStatus, result);
  }

  const success = parseAgyUsage(SUCCESS_FIXTURE);
  const windows =
    success.supported && success.usage.status === "ok"
      ? success.usage.windows.map(({ label, usedPercent }) => ({
          label,
          usedPercent,
        }))
      : [];
  expect(
    "success-windows",
    JSON.stringify(windows) === JSON.stringify(EXPECTED_SUCCESS_WINDOWS),
    windows,
  );

  await runSubprocessScenarios(minimalGuiEnv, expect);
  await runUsageFallbackScenarios(expect, SUCCESS_FIXTURE);
  await runComponentSmokeScenarios(expect);

  if (failures.length > 0) {
    console.error(`smoke-usage: failed cases: ${failures.join(", ")}`);
    process.exitCode = FAILURE_EXIT_CODE;
  }
}

await main();
