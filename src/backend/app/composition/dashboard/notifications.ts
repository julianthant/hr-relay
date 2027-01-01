import { GATE_PARK_WATCH_MS } from "./timeline.js";
import { startStartupObservation } from "./startup-observation.js";
import { createNotificationObserver } from "../../../runs/notifications/observation.js";
import { createModelNotificationSourceReader } from "./notification-sources.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { createNotificationHealthObserver, readNotificationHealth } from "./notification-health.js";
import { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { type IdFactory } from "../../../../rules/identity/identifiers.js";
import {
  LOCAL_OPERATOR_ACTOR_ID,
} from "../../../../rules/identity/ids.js";

import {
  AuthorityDatabase,
} from "../../../storage/sqlite/authority-database.js";
import { createNotificationInbox } from "../../../runs/notifications/inbox.js";
import { createBackfillGapNotifier } from "../../../runs/notifications/backfill-gap.js";
import {
  GateParkObservationSchema,
  createGateParkNotifier,
  type GateParkObservation,
} from "../../../runs/notifications/gate-park.js";

import { createTrustRunReader } from "../../../runs/trust/canonical-reader.js";
import { type RuntimeAdmission } from "../../../storage/admission/admission.js";
import { requireRuntimeAdmission } from "../../../storage/admission/admission-identity.js";
import { listLiveTrustRuns, type TrustRunReader } from "../../../runs/trust/run-reader.js";
import type { LogWriter } from "../../../storage/events/log-writer.js";

export function readGateParks(database: AuthorityDatabase, reader: TrustRunReader = createTrustRunReader(database)): readonly GateParkObservation[] {
  return database.withAuthorityReadSnapshot(() => listLiveTrustRuns(reader).filter(run => run.lifecycle.state === "parked-gate").map((run) => {
    if (run.lifecycle.state !== "parked-gate") {
      throw new Error(`run ${run.envelope.runId} was listed as parked at a gate but reads ${run.lifecycle.state}`);
    }
    return GateParkObservationSchema.parse({
      runId: run.envelope.runId,
      workflowId: run.envelope.workflow,
      gateId: run.lifecycle.gateId,
    });
  }));
}

type NotificationInput = { admission?: RuntimeAdmission; database: AuthorityDatabase; clock: Clock; ids: IdFactory;
  reader: Pick<RunRecordService, "read" | "list">; stateRoot?: string; sampleLogWriterState?: LogWriter["sampleStateVersion"] };

export function createTrustNotifications(input: NotificationInput & { readLanes: Pick<DashboardReadLanes, "model"> }) {
  const model = input.readLanes?.model;
  if (model === undefined) throw new Error("notification-model-missing");
  return composeTrustNotifications(input, signal => createModelNotificationSourceReader(model, signal), true);
}

export function composeTrustNotifications(input: NotificationInput,
  source: (signal: AbortSignal) => Parameters<typeof createNotificationObserver>[0]["read"], sourceReadOnLane: boolean) {
  const { database, clock, ids, stateRoot, sampleLogWriterState } = input;
  const inbox = createNotificationInbox({ authority: database, clock, ids, runReader: input.reader, actorId: LOCAL_OPERATOR_ACTOR_ID });
  const stopping = new AbortController(), signal = stopping.signal;
  const observeHealth = stateRoot === undefined ? undefined : createNotificationHealthObserver({ database, clock, inbox, signal, sampleLogWriterState,
    read: () => readNotificationHealth({ admission: requireRuntimeAdmission(input.admission), database, clock, reader: input.reader, stateRoot, signal, sampleLogWriterState }) });
  let healthDueAt = Infinity;
  let preparation: NodeJS.Timeout | undefined;
  const observation = createNotificationObserver({ inbox, read: source(signal),
    health: async () => {
      if (observeHealth === undefined) return;
      clearTimeout(preparation);
      await observeHealth();
      if (signal.aborted) return;
      const sample = database.authority.notificationHealth.get("wal-growth");
      if (sample === undefined) throw new Error("missing wal-growth observation after storage health pass");
      healthDueAt = Date.parse(sample.observedAt) + 60_000;
      preparation = setTimeout(() => { void observeHealth("prepare"); }, Math.max(0, healthDueAt - clock.nowMs() - 20_000)).unref();
    },
  });
  const observer = Object.freeze({ ...observation, ...(sourceReadOnLane ? { sourceReadOnLane } : {}),
    healthDueAt: () => healthDueAt, async stop() {
      stopping.abort();
      clearTimeout(preparation);
      await observation.stop();
      await observeHealth?.();
    } });
  return { observer, inbox, backfillGapNotifier: createBackfillGapNotifier({ inbox }), gateParkNotifier: createGateParkNotifier({ inbox }), readParks: () => readGateParks(database, input.reader) };
}

export const NOTIFICATION_SOURCE_TABLES = Object.freeze(["runs", "deleted_runs", "run_failures", "run_receipts", "run_results", "notifications"] as const);

export function startNotificationPolling(database: AuthorityDatabase, clock: Clock, observation: ReturnType<typeof createTrustNotifications>["observer"],
  pollList?: () => void) {
  const revision = observation.sourceReadOnLane === true ? undefined : database.changes.trackAuthorityTables(NOTIFICATION_SOURCE_TABLES, "poll-hint");
  let observed = revision?.();
  const changed = revision === undefined ? undefined : () => {
    const current = revision();
    const dirty = current === undefined || current !== observed;
    observed = current;
    return dirty;
  };
  let safetyAt = Infinity;
  let healthDueAt = Infinity;
  const safetyPass = (initial = false) => {
    const startup = initial ? startStartupObservation("notification-observer") : undefined;
    safetyAt = Infinity;
    healthDueAt = Infinity;
    void observation.observe().then(() => {
      const failed = observation.status().state === "failed";
      startup?.(failed ? "failed" : "completed");
      safetyAt = clock.monotonicMs() + (failed ? GATE_PARK_WATCH_MS : 60_000);
      if (!failed) healthDueAt = observation.healthDueAt();
    });
  };
  safetyPass(true);
  const timer = setInterval(() => {
    pollList?.();
    if (clock.monotonicMs() >= safetyAt || clock.nowMs() >= healthDueAt) safetyPass();
    else void observation.observeSources(changed);
  }, GATE_PARK_WATCH_MS);
  timer.unref();
  return timer;
}
