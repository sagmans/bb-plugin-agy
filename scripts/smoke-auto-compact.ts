/**
 * Verifies default-on idle-only auto-compaction settings, zero-send guarantees,
 * active/archive scoped in-flight invalidation guards, policy boundary checks,
 * LRU tracking, and registration topic wiring deterministically offline.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { AutoCompactor, registerAutoCompaction } from "../src/auto-compact.ts";
import {
  analyzeRecentThreadEvents,
  type RecentThreadEvent,
} from "../src/auto-compact-events.ts";
import {
  type AutoCompactThreadCandidate,
  DECISION_COMPACT,
  IDLE_THREAD_STATUS,
} from "../src/auto-compact-policy.ts";
import { ThreadAutoCompactStore } from "../src/auto-compact-state.ts";
import {
  AUTO_COMPACT_ENABLED_SETTING_KEY,
  AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
  MANUAL_USAGE_REFRESH_ENABLED_SETTING_KEY,
  PROVIDER_ID,
} from "../src/constants.ts";
import { definePluginSettings } from "../src/settings.ts";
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

/** Verifies in-flight idle reads bail out cleanly on `thread.active` or `forgetThread`. */
async function runToctouEpochGuardScenario(expect: ExpectFn): Promise<void> {
  const actions: string[] = [];
  const activity = completedTurnActivity({
    seq: SEQ_USAGE_UPDATE,
    type: USAGE_UPDATED_EVENT,
  });
  let releaseRead = () => {};
  const store = new ThreadAutoCompactStore();
  const client = createSmokeCompactorClient(actions, {
    readRecentActivity: async () => {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return activity;
    },
  });
  const compactor = new AutoCompactor(client, new AbortController(), store);
  const idlePrimary = makeThreadCandidate(
    THREAD_ID_PRIMARY,
    IDLE_THREAD_STATUS,
  );
  const idleSecondary = makeThreadCandidate(
    THREAD_ID_SECONDARY,
    IDLE_THREAD_STATUS,
  );

  const racedActive = compactor.handleThreadIdle(idlePrimary);
  await new Promise<void>((resolve) => setTimeout(resolve, ZERO_COUNT));
  compactor.handleThreadActive(THREAD_ID_PRIMARY);
  releaseRead();
  await racedActive;

  const racedForget = compactor.handleThreadIdle(idleSecondary);
  await new Promise<void>((resolve) => setTimeout(resolve, ZERO_COUNT));
  compactor.forgetThread(THREAD_ID_SECONDARY);
  releaseRead();
  await racedForget;
  compactor.dispose();

  expect(
    "auto-compact-toctou-epoch-guards",
    actions.length === ZERO_COUNT &&
      store.peek(THREAD_ID_PRIMARY) === null &&
      store.peek(THREAD_ID_SECONDARY) === null,
    {
      actions,
      primaryStored: store.peek(THREAD_ID_PRIMARY) !== null,
      secondaryStored: store.peek(THREAD_ID_SECONDARY) !== null,
    },
  );
}

/** Verifies `AutoCompactor` skips active threads and compacts an idle turn at most once. */
async function runAutoCompactLifecycleScenarios(
  expect: ExpectFn,
): Promise<void> {
  const storeHealthy = verifyStoreEvictionAndDropRearm();
  const actions: string[] = [];
  const activity = completedTurnActivity({
    seq: SEQ_USAGE_UPDATE,
    type: USAGE_UPDATED_EVENT,
  });
  const compactor = new AutoCompactor(
    createSmokeCompactorClient(actions, {
      readRecentActivity: async () => activity,
    }),
    new AbortController(),
  );

  await compactor.handleThreadIdle(
    makeThreadCandidate(THREAD_ID_PRIMARY, ACTIVE_THREAD_STATUS),
  );
  const idlePrimary = makeThreadCandidate(
    THREAD_ID_PRIMARY,
    IDLE_THREAD_STATUS,
  );
  await compactor.handleThreadIdle(idlePrimary);
  await compactor.handleThreadIdle(idlePrimary);
  compactor.dispose();

  expect(
    "auto-compact-idle-only-lifecycle",
    storeHealthy &&
      JSON.stringify(actions) === JSON.stringify(["idle-compact"]),
    { storeHealthy, actions },
  );
}

/** Builds a minimal BB plugin stub capturing setting defaults, event topics, and SDK calls. */
function createRegistrationStub(
  getEnabled: () => unknown,
  counters: { sends: number; compacts: number; contexts: number },
) {
  const topics: string[] = [];
  const listeners = new Map<string, ThreadListener>();
  let definedSchema: Record<string, { default?: unknown }> = {};
  let dispose = () => {};
  const idleThread = makeThreadCandidate(THREAD_ID_PRIMARY, IDLE_THREAD_STATUS);
  const history: RecentThreadEvent[] = [
    {
      seq: SEQ_TURN_COMPLETE,
      type: TURN_COMPLETED_EVENT,
      data: { status: COMPLETED_STATUS },
    },
    { seq: SEQ_USAGE_UPDATE, type: USAGE_UPDATED_EVENT },
    { seq: SEQ_TURN_START, type: TURN_STARTED_EVENT },
  ];

  const bb = {
    pluginId: PROVIDER_ID,
    settings: {
      define: (schema: Record<string, { default?: unknown }>) => {
        definedSchema = schema;
        return {
          get: async () => ({
            manualUsageRefreshEnabled: true,
            autoCompactEnabled: getEnabled(),
            autoCompactTokenThreshold: AUTO_COMPACT_TOKEN_THRESHOLD_DEFAULT,
          }),
        };
      },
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
          counters.contexts += 1;
          return { usage: ABOVE_THRESHOLD_USAGE };
        },
        events: {
          list: async ({ types }: { types: readonly string[] }) =>
            history.filter((event) => types.includes(event.type)),
        },
        send: async () => {
          counters.sends += 1;
          return { delivery: "sent" };
        },
        compact: async () => {
          counters.compacts += 1;
        },
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BbPluginApi;

  return {
    bb,
    idleThread,
    topics,
    listeners,
    getSchema: () => definedSchema,
    dispose: () => dispose(),
  };
}

/** Verifies schema defaults, strict boolean gating, no active-events listener, and zero sends. */
async function runAutoCompactRegistrationScenarios(
  expect: ExpectFn,
): Promise<void> {
  let enabled: unknown = false;
  const counters = { sends: 0, compacts: 0, contexts: 0 };
  const stub = createRegistrationStub(() => enabled, counters);

  const settings = definePluginSettings(stub.bb);
  registerAutoCompaction(stub.bb, settings);
  const schema = stub.getSchema();
  const idleListener = stub.listeners.get(IDLE_TOPIC);
  const activeListener = stub.listeners.get(ACTIVE_TOPIC);

  await idleListener?.({ thread: stub.idleThread });
  enabled = "false";
  await idleListener?.({ thread: stub.idleThread });
  const countsWhenDisabled = { ...counters };

  enabled = true;
  await idleListener?.({ thread: stub.idleThread });
  activeListener?.({ thread: stub.idleThread });
  stub.dispose();

  expect(
    "auto-compact-default-on-idle-and-zero-send",
    schema[AUTO_COMPACT_ENABLED_SETTING_KEY]?.default === true &&
      schema[MANUAL_USAGE_REFRESH_ENABLED_SETTING_KEY]?.default === true &&
      !stub.topics.includes(ACTIVE_EVENTS_TOPIC) &&
      countsWhenDisabled.sends === ZERO_COUNT &&
      countsWhenDisabled.compacts === ZERO_COUNT &&
      countsWhenDisabled.contexts === ZERO_COUNT &&
      counters.sends === ZERO_COUNT &&
      counters.compacts === SINGLE_CALL,
    {
      autoCompactDefault: schema[AUTO_COMPACT_ENABLED_SETTING_KEY]?.default,
      manualRefreshDefault:
        schema[MANUAL_USAGE_REFRESH_ENABLED_SETTING_KEY]?.default,
      topics: stub.topics,
      countsWhenDisabled,
      counters,
    },
  );
}

/** Runs all offline idle-only auto-compaction policy, TOCTOU, store, and registration scenarios. */
export async function runAutoCompactSmokeScenarios(
  expect: ExpectFn,
): Promise<void> {
  runAutoCompactPolicyScenarios(expect);
  await runToctouEpochGuardScenario(expect);
  await runAutoCompactLifecycleScenarios(expect);
  await runAutoCompactRegistrationScenarios(expect);
}
