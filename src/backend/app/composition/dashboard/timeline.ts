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

export async function composeDashboardTimeline(input: { database: AuthorityDatabase; clock: Clock; loggingRepository: Parameters<typeof createNoteTimelineWriter>[0]["repository"]; projection: ReturnType<typeof createOperatorProjection>; startupCleanups: StartupCleanup[]; admission: RuntimeAdmission; readLanes?: DashboardReadLanes; logs?: Pick<LogWriter, "ready" | "committedRevision" | "onTimelineCommitted">; lifecycle: DiagnosticRetentionSweepDependencies["lifecycle"]; debugEvents: DebugEventEmitter }) {
  const { database, clock, loggingRepository, projection, startupCleanups, admission, readLanes, lifecycle, debugEvents } = input;
  const noteWriter = createNoteTimelineWriter({ repository: loggingRepository, clock });

  const cutoff = (days: number) => localDatePart(new Date(clock.nowMs() - days * 24 * 60 * 60 * 1000));
  const pruneLogs = () => { database.authority.timelineEvents.pruneLogs({
    timelineBefore: cutoff(EVENT_STREAM_RETENTION_DAYS), debugBefore: cutoff(DEBUG_EVENT_RETENTION_DAYS) }); };
  pruneLogs();

  const reportRetentionFailure = (area: string) => debugEvents.emit({
    category: "boot", phase: "failed", correlationId: randomUUID(), area, reason: "purge-failed",
  });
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

  const workerTables = ["runs", "deleted_runs", "worker_slots", "worker_pools", "run_batches", "auth_leases", "write_intents"] as const;
  const revision = database.changes.trackAuthorityTables(["run_evidence", ...workerTables], "poll-hint");
  const workerRevision = database.changes.trackAuthorityTables(workerTables, "poll-hint");
  const startupTimelineRevision = database.changes.trackAuthorityTables(["run_evidence"], "poll-hint");
  let key: ReturnType<AuthorityDatabase["changes"]["capturedChangeKey"]> | { state: "retry" } = database.changes.pollCapturedChangeKey();
  const startupWorkers = workerRevision();
  let startupTimeline = startupTimelineRevision();
  let observed = revision();
  let observedLog = input.logs?.committedRevision();
  let lastWall = clock.nowMs(), leaseExpiry = Infinity;
  let safetyAt = clock.monotonicMs() + 60_000;

  const lanes = readLanes ?? createDashboardReadHost({ admission, database, clock, lanes: ["navigation", "model"] });
  if (readLanes === undefined) startupCleanups.push(() => lanes.close());
  const fold = startStartupObservation("timeline-fold");
  if (lanes.model === undefined) await projection.rebuildFromAuthority(yieldToTimersAndRequests);
  else await initializeDashboardReadModel(lanes.model, projection);
  const initialHealth = projection.health();
  fold?.(initialHealth.state === "degraded" ? "failed" : "completed");
  if (initialHealth.state === "degraded") {
    throw new Error(`dashboard refused to start over a degraded projection: ${initialHealth.lastError ?? "unknown"}`);
  }
  projection.rebuildFromTimeline();
  const reader = createDashboardBackgroundReader(lanes);
  const stopping = new AbortController();
  let pending: Promise<void> | undefined, stopped = false, checkAfterRead = false, initialRead = true;
  let scheduledCheck: NodeJS.Immediate | undefined;
  const startRead = (now: number, workersAtStart: number | undefined) => {
    const observation = initialRead ? startStartupObservation("timeline-observer") : undefined;
    const workerRevisionState = () => {
      const current = workerRevision();
      return { readUnchanged: current !== undefined && current === workersAtStart,
        startupUnchanged: current !== undefined && current === startupWorkers };
    };
    pending = projection.pollBackground(async request => {
      await input.logs?.ready;
      return reader.read(input.logs === undefined ? request : { ...request, readLogFiles: true }, stopping.signal);
    }, now, workerRevisionState).then(expiry => {
      observation?.(expiry === undefined ? "superseded" : "completed");
      if (expiry === undefined) {
        key = { state: "retry" };
        checkAfterRead = true;
      } else leaseExpiry = expiry;
    }).catch((error: unknown) => {
      if (stopped) return;
      if (error instanceof AuthoritySnapshotChangedError || (error instanceof Error && error.message === "dashboard-background-worker-cursor-stale")) {
        observation?.("superseded");
        key = { state: "retry" };
      } else {
        observation?.("failed");
        projection.backgroundReadFailed(error);
      }
    }).finally(() => {
      pending = undefined;
      initialRead = false;
      if (checkAfterRead && !stopped) {
        checkAfterRead = false;
        check();
      }
    });
    return pending;
  };
  function check() {
    clearImmediate(scheduledCheck);
    scheduledCheck = undefined;
    if (stopped) return;
    lanes.refreshModel?.();
    try {
      const now = clock.nowMs(), elapsed = clock.monotonicMs();
      const safety = elapsed >= safetyAt;
      const leaseDue = now >= leaseExpiry || now < lastWall;
      const degraded = projection.logHealth().state === "degraded" || projection.health().state === "degraded";
      const current = safety || leaseDue || degraded ? database.changes.capturedChangeKey() : database.changes.pollCapturedChangeKey();
      const unchanged = !("state" in key) && key.changeLogSeq === current.changeLogSeq && key.schemaCookie === current.schemaCookie;
      const currentLog = input.logs?.committedRevision();
      const logChanged = currentLog !== observedLog;
      if (unchanged && !logChanged && !safety && !leaseDue && !degraded) {
        lastWall = now;
        return;
      }
      if (!unchanged || projection.health().state === "degraded") projection.ingestAuthority();
      if (pending !== undefined) {
        checkAfterRead = true;
        if (input.logs === undefined && initialRead && !degraded && !unchanged) {
          const nextTimeline = startupTimelineRevision();
          if (nextTimeline === undefined || nextTimeline !== startupTimeline) projection.ingestFromTimeline();
          startupTimeline = nextTimeline;
        }
        return;
      }
      lastWall = now;
      const next = revision();
      if (safety || leaseDue || degraded || logChanged || "state" in key || next === undefined || next !== observed) void startRead(now, workerRevision());
      key = current;
      observed = next;
      observedLog = currentLog;
      if (safety) safetyAt = elapsed + 60_000;
    } catch (error) {
      projection.backgroundReadFailed(error);
    }
  }
  void startRead(lastWall, startupWorkers);
  const unsubscribe = input.logs?.onTimelineCommitted(() => { scheduledCheck ??= setImmediate(check); });
  const timelineTimer = setInterval(check, TIMELINE_POLL_MS);
  timelineTimer.unref();
  const settled = async () => {
    while (scheduledCheck !== undefined || pending !== undefined) {
      if (scheduledCheck !== undefined) check();
      if (pending !== undefined) await pending;
    }
  };
  const stopTimeline = async () => {
    stopped = true;
    unsubscribe?.();
    clearImmediate(scheduledCheck);
    scheduledCheck = undefined;
    clearInterval(timelineTimer);
    stopping.abort(new Error("dashboard-background-read-cancelled"));
    await settled();
    if (readLanes === undefined) await lanes.close();
  };
  startupCleanups.push(stopTimeline);
  return { noteWriter, timelineTimer, diagnosticRetentionTimer, settled, stopTimeline };
}
