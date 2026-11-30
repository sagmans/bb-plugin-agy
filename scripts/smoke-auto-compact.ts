/**
 * Verifies opt-in idle-only auto-compaction defaults, zero-send guarantees,
 * policy boundary guards, LRU state tracking, and registration topic wiring so
 * regressions fail `npm run smoke` deterministically offline.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { AutoCompactor } from "../src/auto-compact.ts";
import {
  analyzeRecentThreadEvents,
  type RecentThreadEvent,
} from "../src/auto-compact-events.ts";
import {
  type AutoCompactThreadCandidate,
  DECISION_COMPACT,
  IDLE_THREAD_STATUS,
} from "../src/auto-compact-policy.ts";
import { registerAutoCompaction } from "../src/auto-compact-registration.ts";
import { ThreadAutoCompactStore } from "../src/auto-compact-state.ts";
import {
  AUTO_COMPACT_ENABLED_DEFAULT,
  AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
  PROVIDER_ID,
} from "../src/constants.ts";
import {
  ABOVE_THRESHOLD_USAGE,
  ACTIVE_THREAD_STATUS,
  ALREADY_COMPACTED_SKIP_REASON,
  COMPACTION_ITEM_ID,
  COMPACTION_ITEM_TYPE,
  COMPACTION_TURN_SKIP_REASON,
  COMPLETED_STATUS,
  completedTurnActivity,
  createSmokeCompactorClient,
  evaluateSmokePolicy,
  INTERRUPTED_EVENT,
  ITEM_STARTED_EVENT,
  LRU_CAPACITY_TWO,
  makeThreadCandidate,
  NO_TURN_SKIP_REASON,
  SEQ_COMPACTED,
  SEQ_COMPACTION_ITEM,
  SEQ_INTERRUPT,
  SEQ_TURN_COMPLETE,
  SEQ_TURN_START,
  SEQ_USAGE_UPDATE,
  THREAD_COMPACTED_EVENT,
  THREAD_ID_EVICT,
  THREAD_ID_PRIMARY,
  THREAD_ID_SECONDARY,
  TURN_COMPLETED_EVENT,
  TURN_STARTED_EVENT,
  USAGE_UPDATED_EVENT,
  ZERO_COUNT,
} from "./smoke-auto-compact-fixtures.ts";
import type { ExpectFn } from "./smoke-rpc-scenarios.ts";

const ACTIVE_EVENTS_TOPIC = "experimental_thread.events" as const;
const IDLE_TOPIC = "thread.idle" as const;
const ACTIVE_TOPIC = "thread.active" as const;
const SINGLE_CALL = 1 as const;

type ThreadListener = (payload: {
  thread: AutoCompactThreadCandidate;
}) => void | Promise<void>;

/** Verifies idle policy guards against compaction turns, interruptions, and prior compactions. */
function runAutoCompactPolicyScenarios(expect: ExpectFn): void {
  const usageEvent: RecentThreadEvent = {
    seq: SEQ_USAGE_UPDATE,
    type: USAGE_UPDATED_EVENT,
  };
  const skippedCompactionTurn = evaluateSmokePolicy(
    completedTurnActivity(usageEvent, {
      seq: SEQ_COMPACTION_ITEM,
      type: ITEM_STARTED_EVENT,
      data: { item: { id: COMPACTION_ITEM_ID, type: COMPACTION_ITEM_TYPE } },
    }),
  );
  const interruptedDecision = evaluateSmokePolicy(
    analyzeRecentThreadEvents([
      { seq: SEQ_INTERRUPT, type: INTERRUPTED_EVENT },
      {
        seq: SEQ_TURN_COMPLETE,
        type: TURN_COMPLETED_EVENT,
        data: { status: COMPLETED_STATUS },
      },
      usageEvent,
      { seq: SEQ_TURN_START, type: TURN_STARTED_EVENT },
    ]),
  );
  const alreadyCompacted = evaluateSmokePolicy(
    analyzeRecentThreadEvents([
      { seq: SEQ_COMPACTED, type: THREAD_COMPACTED_EVENT },
      {
        seq: SEQ_TURN_COMPLETE,
        type: TURN_COMPLETED_EVENT,
        data: { status: COMPLETED_STATUS },
      },
      usageEvent,
      { seq: SEQ_TURN_START, type: TURN_STARTED_EVENT },
    ]),
  );
  const readyIdle = evaluateSmokePolicy(completedTurnActivity(usageEvent));

  expect(
    "auto-compact-idle-policy-guards",
    skippedCompactionTurn.action === "skip" &&
      skippedCompactionTurn.reason === COMPACTION_TURN_SKIP_REASON &&
      interruptedDecision.action === "skip" &&
      interruptedDecision.reason === NO_TURN_SKIP_REASON &&
      alreadyCompacted.action === "skip" &&
      alreadyCompacted.reason === ALREADY_COMPACTED_SKIP_REASON &&
      readyIdle.action === DECISION_COMPACT,
    {
      skippedCompactionTurn,
      interruptedDecision,
      alreadyCompacted,
      readyIdle,
    },
  );
}

/** Verifies bounded LRU eviction and threshold-drop re-arming without durable yield state. */
function verifyStoreEvictionAndDropRearm(): boolean {
  const store = new ThreadAutoCompactStore(LRU_CAPACITY_TWO);
  const first = store.ensure(THREAD_ID_PRIMARY);
  store.markAttempted(THREAD_ID_PRIMARY, first, SEQ_TURN_START);
  store.ensure(THREAD_ID_SECONDARY);
  store.ensure(THREAD_ID_PRIMARY);
  store.ensure(THREAD_ID_EVICT);
  store.clearAwaitingDrop(THREAD_ID_PRIMARY);
  const primaryAfterDrop = store.peek(THREAD_ID_PRIMARY);

  return (
    store.peek(THREAD_ID_SECONDARY) === null &&
    primaryAfterDrop !== null &&
    primaryAfterDrop.awaitingDropOrNewTurn === false &&
    primaryAfterDrop.lastAttemptedIdleTurnSeq === SEQ_TURN_START
  );
}

/** Verifies `AutoCompactor` skips active threads, compacts idle once, and cancels deferred idle on active. */
async function runAutoCompactLifecycleScenarios(
  expect: ExpectFn,
): Promise<void> {
  const storeHealthy = verifyStoreEvictionAndDropRearm();
  const actions: string[] = [];
  const activity = completedTurnActivity({
    seq: SEQ_USAGE_UPDATE,
    type: USAGE_UPDATED_EVENT,
  });
  let releaseFirst = () => {};
  let firstReadEntered = false;

  const client = createSmokeCompactorClient(actions, {
    readRecentActivity: async () => {
      if (!firstReadEntered) {
        firstReadEntered = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return activity;
    },
  });

  const compactor = new AutoCompactor(client, new AbortController());
  await compactor.handleThreadIdle(
    makeThreadCandidate(THREAD_ID_PRIMARY, ACTIVE_THREAD_STATUS),
  );
  const actionsAfterActive = [...actions];

  const idlePrimary = makeThreadCandidate(
    THREAD_ID_PRIMARY,
    IDLE_THREAD_STATUS,
  );
  const firstIdle = compactor.handleThreadIdle(idlePrimary);
  await new Promise<void>((resolve) => setTimeout(resolve, ZERO_COUNT));
  await compactor.handleThreadIdle(idlePrimary);
  compactor.handleThreadActive(THREAD_ID_PRIMARY);
  releaseFirst();
  await firstIdle;
  await compactor.handleThreadIdle(idlePrimary);
  compactor.dispose();

  expect(
    "auto-compact-idle-only-lifecycle",
    storeHealthy &&
      actionsAfterActive.length === ZERO_COUNT &&
      JSON.stringify(actions) === JSON.stringify(["idle-compact"]),
    { storeHealthy, actionsAfterActive, actions },
  );
}

/** Verifies registration defaults disabled, never subscribes to active events, and never calls `threads.send`. */
async function runAutoCompactRegistrationScenarios(
  expect: ExpectFn,
): Promise<void> {
  let enabled: boolean = AUTO_COMPACT_ENABLED_DEFAULT;
  let sendCalls = 0;
  let compactCalls = 0;
  let contextReads = 0;
  const topics: string[] = [];
  const listeners = new Map<string, ThreadListener>();
  let dispose = () => {};
  const history: RecentThreadEvent[] = [
    {
      seq: SEQ_TURN_COMPLETE,
      type: TURN_COMPLETED_EVENT,
      data: { status: COMPLETED_STATUS },
    },
    { seq: SEQ_USAGE_UPDATE, type: USAGE_UPDATED_EVENT },
    { seq: SEQ_TURN_START, type: TURN_STARTED_EVENT },
  ];
  const idleThread = makeThreadCandidate(THREAD_ID_PRIMARY, IDLE_THREAD_STATUS);

  const bb = {
    pluginId: PROVIDER_ID,
    settings: {
      define: () => ({
        get: async () => ({
          manualUsageRefreshEnabled: true,
          autoCompactEnabled: enabled,
          autoCompactTokenThreshold: AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
        }),
      }),
    },
    events: {
      on: (topic: string, listener: ThreadListener) => {
        topics.push(topic);
        listeners.set(topic, listener);
      },
    },
    onDispose: (callback: () => void) => {
      dispose = callback;
    },
    sdk: {
      threads: {
        get: async () => idleThread,
        context: async () => {
          contextReads += 1;
          return { usage: ABOVE_THRESHOLD_USAGE };
        },
        events: {
          list: async ({ types }: { types: readonly string[] }) =>
            history.filter((event) => types.includes(event.type)),
        },
        send: async () => {
          sendCalls += 1;
          return { delivery: "sent" };
        },
        compact: async () => {
          compactCalls += 1;
        },
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BbPluginApi;

  registerAutoCompaction(bb);
  const idleListener = listeners.get(IDLE_TOPIC);
  const activeListener = listeners.get(ACTIVE_TOPIC);
  await idleListener?.({ thread: idleThread });
  const countsWhenDisabled = { sendCalls, compactCalls, contextReads };

  enabled = true;
  await idleListener?.({ thread: idleThread });
  activeListener?.({ thread: idleThread });
  dispose();

  expect(
    "auto-compact-opt-in-and-zero-send",
    !topics.includes(ACTIVE_EVENTS_TOPIC) &&
      countsWhenDisabled.sendCalls === ZERO_COUNT &&
      countsWhenDisabled.compactCalls === ZERO_COUNT &&
      countsWhenDisabled.contextReads === ZERO_COUNT &&
      sendCalls === ZERO_COUNT &&
      compactCalls === SINGLE_CALL,
    { topics, countsWhenDisabled, sendCalls, compactCalls },
  );
}

/** Runs all offline idle-only auto-compaction policy, store, and registration smoke scenarios. */
export async function runAutoCompactSmokeScenarios(
  expect: ExpectFn,
): Promise<void> {
  expect(
    "auto-compact-default-disabled",
    (AUTO_COMPACT_ENABLED_DEFAULT as boolean) === false,
    { defaultEnabled: AUTO_COMPACT_ENABLED_DEFAULT },
  );
  runAutoCompactPolicyScenarios(expect);
  await runAutoCompactLifecycleScenarios(expect);
  await runAutoCompactRegistrationScenarios(expect);
}
