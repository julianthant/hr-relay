import { randomUUID } from "node:crypto";
import { DEBUG_EVENT_RETENTION_DAYS, EVENT_STREAM_RETENTION_DAYS } from "../../../../models/events/retention.js";
import { ArtifactRefSchema } from "../../../../models/artifacts/artifacts.js";
import { localDatePart } from "../../../../rules/time/clock.js";
import type { createOperatorProjection } from "./queue.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { createNoteTimelineWriter } from "../../../storage/events/note-timeline-writer.js";
import type { LogWriter } from "../../../storage/events/log-writer.js";
import { createDashboardBackgroundReader } from "../../../storage/sqlite/dashboard-background-read-worker.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { AuthoritySnapshotChangedError } from "../../../storage/sqlite/authority-errors.js";
import { createDashboardReadHost, type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { type StartupCleanup } from "./runtime-contracts.js";
import { createDiagnosticRetentionSweep, type DiagnosticRetentionSweepDependencies } from "../../../logs/diagnostics/diagnostic-retention.js";
import type { DebugEventEmitter } from "../../../logs/debug-events.js";
import type { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { inspectArtifactDeletionFile } from "../../../storage/artifacts/content-addressed-artifact-writer.js";
import { startStartupObservation } from "./startup-observation.js";
import { initializeDashboardReadModel } from "./read-model.js";
import { yieldToTimersAndRequests } from "./startup-turn.js";

const TIMELINE_POLL_MS = 250;
const RETENTION_SWEEP_MS = 24 * 60 * 60 * 1000;

export const GATE_PARK_WATCH_MS = 1_000;

type TimelineInput = { database: AuthorityDatabase; clock: Clock; loggingRepository: Parameters<typeof createNoteTimelineWriter>[0]["repository"];
  projection: ReturnType<typeof createOperatorProjection>; startupCleanups: StartupCleanup[]; admission: RuntimeAdmission;
  readLanes?: DashboardReadLanes;
  logs?: Pick<LogWriter, "ready" | "committedRevision" | "onTimelineCommitted"> & Partial<Pick<LogWriter, "onPruneDeferred">>;
  lifecycle: DiagnosticRetentionSweepDependencies["lifecycle"]; debugEvents: DebugEventEmitter };

function scheduleRetention({ database, clock, startupCleanups, admission, lifecycle, debugEvents, logs }: TimelineInput) {
  const cutoff = (days: number) => localDatePart(new Date(clock.nowMs() - days * 24 * 60 * 60 * 1000));
  const pruneLogs = () => { database.authority.timelineEvents.pruneLogs({
    timelineBefore: cutoff(EVENT_STREAM_RETENTION_DAYS), debugBefore: cutoff(DEBUG_EVENT_RETENTION_DAYS) }); };
  const reportRetentionFailure = (area: string) => debugEvents.emit({
    category: "boot", phase: "failed", correlationId: randomUUID(), area, reason: "purge-failed",
  });
  const unsubscribe = logs?.onPruneDeferred?.(() => { reportRetentionFailure("log-retention"); });
  if (unsubscribe !== undefined) startupCleanups.push(unsubscribe);
  pruneLogs();
  const retention = createDiagnosticRetentionSweep({ authority: database.authority, clock, lifecycle });
  const sweepDiagnostics = () => {
    try {
      const { purged } = database.custody.sweepOrdinaryDiagnostics(clock.now().toISOString());
      const eligible = purged.filter(bundleId => {
        const bundle = database.authority.diagnosticBundles.get(bundleId);
        if (bundle === undefined) throw new Error(`diagnostic-retention-bundle-missing: ${bundleId}`);
        for (const attachment of bundle.attachments) {
          try {
            inspectArtifactDeletionFile(admission, ArtifactRefSchema.parse({ id: attachment.artifactId,
              sha256: attachment.digest, bytes: attachment.byteLength, mediaType: attachment.mediaType }));
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
            throw error;
          }
          return false;
        }
        return true;
      });
      retention.sweep(eligible);
    } catch {
      reportRetentionFailure("diagnostic-retention");
    }
  };
  sweepDiagnostics();
  const diagnosticRetentionTimer = setInterval(() => {
    try { pruneLogs(); } catch { reportRetentionFailure("log-retention"); }
    sweepDiagnostics();
  }, RETENTION_SWEEP_MS);
  diagnosticRetentionTimer.unref();
  startupCleanups.push(() => clearInterval(diagnosticRetentionTimer));

  return diagnosticRetentionTimer;
}

function timelineState({ database, clock, logs }: TimelineInput) {
  const workerTables = ["runs", "deleted_runs", "worker_slots", "worker_pools", "run_batches", "auth_leases", "write_intents"] as const;
  const revision = database.changes.trackAuthorityTables(["run_evidence", ...workerTables], "poll-hint");
  const workerRevision = database.changes.trackAuthorityTables(workerTables, "poll-hint");
  const startupTimelineRevision = database.changes.trackAuthorityTables(["run_evidence"], "poll-hint");
  const key = database.changes.pollCapturedChangeKey();
  const startupWorkers = workerRevision();
  const startupTimeline = startupTimelineRevision();
  const observed = revision();
  const observedLog = logs?.committedRevision();
  const lastWall = clock.nowMs(), leaseExpiry = Infinity;
  const safetyAt = clock.monotonicMs() + 60_000;
  const state: { key: typeof key | { state: "retry" }; pending: Promise<void> | undefined; scheduledCheck: NodeJS.Immediate | undefined } = {
    key, pending: undefined, scheduledCheck: undefined,
  };
  return { ...state, startupWorkers, startupTimeline, observed, observedLog, lastWall, leaseExpiry, safetyAt,
    revision, workerRevision, startupTimelineRevision, stopped: false, checkAfterRead: false, initialRead: true };
}

type TimelineState = ReturnType<typeof timelineState>;

function backgroundRead(input: TimelineInput, state: TimelineState, lanes: DashboardReadLanes, check: () => void) {
  const { projection } = input;
  const { workerRevision, startupWorkers } = state;
  const reader = createDashboardBackgroundReader(lanes);
  const stopping = new AbortController();
  const startRead = (now: number, workersAtStart: number | undefined) => {
    const observation = state.initialRead ? startStartupObservation("timeline-observer") : undefined;
    const workerRevisionState = () => {
      const current = workerRevision();
      return { readUnchanged: current !== undefined && current === workersAtStart,
        startupUnchanged: current !== undefined && current === startupWorkers };
    };
    state.pending = projection.pollBackground(async request => {
      await input.logs?.ready;
      return reader.read(input.logs === undefined ? request : { ...request, readLogFiles: true }, stopping.signal);
    }, now, workerRevisionState).then(expiry => {
      observation?.(expiry === undefined ? "superseded" : "completed");
      if (expiry === undefined) {
        state.key = { state: "retry" };
        state.checkAfterRead = true;
      } else state.leaseExpiry = expiry;
    }).catch((error: unknown) => {
      if (state.stopped) return;
      if (error instanceof AuthoritySnapshotChangedError || (error instanceof Error && error.message === "dashboard-background-worker-cursor-stale")) {
        observation?.("superseded");
        state.key = { state: "retry" };
      } else {
        observation?.("failed");
        projection.backgroundReadFailed(error);
      }
    }).finally(() => {
      state.pending = undefined;
      state.initialRead = false;
      if (state.checkAfterRead && !state.stopped) {
        state.checkAfterRead = false;
        check();
      }
    });
    return state.pending;
  };
  return { startRead, stopping };
}

function pollStatus(input: TimelineInput, state: TimelineState) {
  const { database, clock, projection } = input;
  const now = clock.nowMs(), elapsed = clock.monotonicMs();
  const safety = elapsed >= state.safetyAt;
  const leaseDue = now >= state.leaseExpiry || now < state.lastWall;
  const degraded = projection.logHealth().state === "degraded" || projection.health().state === "degraded";
  const current = safety || leaseDue || degraded ? database.changes.capturedChangeKey() : database.changes.pollCapturedChangeKey();
  const unchanged = !("state" in state.key) && state.key.changeLogSeq === current.changeLogSeq && state.key.schemaCookie === current.schemaCookie;
  const currentLog = input.logs?.committedRevision();
  const logChanged = currentLog !== state.observedLog;
  const refresh = safety || leaseDue || degraded || logChanged;
  return { now, elapsed, safety, current, unchanged, currentLog, degraded, refresh };
}

function pollChanges(input: TimelineInput, state: TimelineState, startRead: ReturnType<typeof backgroundRead>["startRead"]) {
  const { projection } = input;
  const { revision, workerRevision } = state;
  const { now, elapsed, safety, current, unchanged, currentLog, degraded, refresh } = pollStatus(input, state);
  if (unchanged && !refresh) {
    state.lastWall = now;
    return;
  }
  if (!unchanged || projection.health().state === "degraded") projection.ingestAuthority();
  if (state.pending !== undefined) {
    state.checkAfterRead = true;
    ingestPending(input, state, degraded, unchanged);
    return;
  }
  state.lastWall = now;
  const next = revision();
  if (refresh || "state" in state.key || next === undefined || next !== state.observed) void startRead(now, workerRevision());
  state.key = current;
  state.observed = next;
  state.observedLog = currentLog;
  if (safety) state.safetyAt = elapsed + 60_000;
}

function ingestPending({ logs, projection }: TimelineInput, state: TimelineState, degraded: boolean, unchanged: boolean) {
  if (logs === undefined && state.initialRead && !degraded && !unchanged) {
    const nextTimeline = state.startupTimelineRevision();
    if (nextTimeline === undefined || nextTimeline !== state.startupTimeline) projection.ingestFromTimeline();
    state.startupTimeline = nextTimeline;
  }
}

export async function composeDashboardTimeline(input: TimelineInput) {
  const { database, clock, loggingRepository, projection, startupCleanups, admission, readLanes } = input;
  const noteWriter = createNoteTimelineWriter({ repository: loggingRepository, clock });
  const diagnosticRetentionTimer = scheduleRetention(input);
  const state = timelineState(input);
  const fold = startStartupObservation("timeline-fold");
  if (readLanes?.model === undefined) await projection.rebuildFromAuthority(yieldToTimersAndRequests);
  else await initializeDashboardReadModel(readLanes.model, projection);
  const initialHealth = projection.health();
  fold?.(initialHealth.state === "degraded" ? "failed" : "completed");
  if (initialHealth.state === "degraded") {
    throw new Error(`dashboard refused to start over a degraded projection: ${initialHealth.lastError ?? "unknown"}`);
  }
  projection.rebuildFromTimeline();
  const lanes = readLanes ?? createDashboardReadHost({ admission, database, clock, lanes: ["navigation"] });
  const { startRead, stopping } = backgroundRead(input, state, lanes, check);
  function check() {
    clearImmediate(state.scheduledCheck);
    state.scheduledCheck = undefined;
    if (state.stopped) return;
    lanes.refreshModel?.();
    try {
      pollChanges(input, state, startRead);
    } catch (error) {
      projection.backgroundReadFailed(error);
    }
  }
  void startRead(state.lastWall, state.startupWorkers);
  const unsubscribe = input.logs?.onTimelineCommitted(() => { state.scheduledCheck ??= setImmediate(check); });
  const timelineTimer = setInterval(check, TIMELINE_POLL_MS);
  timelineTimer.unref();
  const settled = async () => {
    while (state.scheduledCheck !== undefined || state.pending !== undefined) {
      if (state.scheduledCheck !== undefined) check();
      if (state.pending !== undefined) await state.pending;
    }
  };
  const stopTimeline = async () => {
    state.stopped = true;
    unsubscribe?.();
    clearImmediate(state.scheduledCheck);
    state.scheduledCheck = undefined;
    clearInterval(timelineTimer);
    stopping.abort(new Error("dashboard-background-read-cancelled"));
    await settled();
    if (readLanes === undefined) await lanes.close();
  };
  startupCleanups.push(stopTimeline);
  return { noteWriter, timelineTimer, diagnosticRetentionTimer, settled, stopTimeline };
}
