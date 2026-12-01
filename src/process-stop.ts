/**
 * Neutral portable child-process teardown helper shared by host quota probes
 * and ACP model discovery so `SIGTERM` escalates to `SIGKILL` and finally
 * settles even when a wedged descendant holds stdio pipes open.
 */

import type { ChildProcess } from "node:child_process";
import { experimental_killPortableProcess } from "@get-bb/plugin-sdk/provider-bridge";

const KILL_SETTLE_ESCALATION_STEPS = 2 as const;
const TERMINATION_SIGNAL: NodeJS.Signals = "SIGTERM";
const FORCE_KILL_SIGNAL: NodeJS.Signals = "SIGKILL";

/** Sends `SIGTERM`, escalates to `SIGKILL` after `settleTimeoutMs`, then invokes `onForcedGiveUp`. */
export function stopPortableChild(
  child: ChildProcess,
  settleTimeoutMs: number,
  onForcedGiveUp: () => void,
): () => void {
  experimental_killPortableProcess(child, TERMINATION_SIGNAL);
  const escalateTimer = setTimeout(() => {
    experimental_killPortableProcess(child, FORCE_KILL_SIGNAL);
  }, settleTimeoutMs);
  const giveUpTimer = setTimeout(
    onForcedGiveUp,
    settleTimeoutMs * KILL_SETTLE_ESCALATION_STEPS,
  );
  return () => {
    clearTimeout(escalateTimer);
    clearTimeout(giveUpTimer);
  };
}
