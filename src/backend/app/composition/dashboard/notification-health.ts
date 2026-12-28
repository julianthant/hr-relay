import { existsSync, readdirSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { readStoppedBackupMembership } from "../../../storage/sqlite/backup-manifests.js";
import type { NotificationHealthSchema } from "../../../storage/sqlite/notification-publications.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { NotificationInbox } from "../../../runs/notifications/inbox.js";
import { StorageHealthConcernSchema } from "../../../../rules/notifications/notification-triggers.js";
import { ProjectionDegradedError } from "../../../runs/commands/refusals.js";
import { listCanonicalRunsInTurns } from "../../../runs/queries/canonical-runs.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { assertSourceClosuresProved, rememberUnprovedSourceClosure } from "../../../storage/source-closure.js";
import { createHealthAdmissionRecovery } from "../../../storage/sqlite/witness-write-client.js";
import type { LogWriter } from "../../../storage/events/log-writer.js";
export interface NotificationHealthReading { freeBytes: number; walBytes: number; failedBackups: readonly string[]; leaseExpired: boolean }
type ChangeKey = ReturnType<AuthorityDatabase["changeKey"]>;
type LogWriterSample = LogWriter["sampleStateVersion"];
type HeartbeatSample = { key: ChangeKey; writerVersion?: string; heartbeats: readonly number[] };
const heartbeatSamples = new WeakMap<AuthorityDatabase, HeartbeatSample>();
const sameOwner = (a: ChangeKey, b: ChangeKey) => a.authorityGeneration === b.authorityGeneration && a.totalChanges === b.totalChanges;
const sameKey = (a: ChangeKey, b: ChangeKey) => sameOwner(a, b) && a.dataVersion === b.dataVersion;
async function sampleAt(database: AuthorityDatabase, key: ChangeKey, sample: LogWriterSample): Promise<string | undefined> {
  const writerVersion = await sample();
  return sameKey(key, database.changeKey()) ? writerVersion : undefined;
}
const HEARTBEAT_WALK_ATTEMPTS = 3;
type RunRows = readonly RunRecord[] | undefined;
type HeartbeatWalk = { key: ChangeKey; heartbeats: readonly number[] };
type WalkAttempt = { key: ChangeKey; rows: RunRows };
function heartbeatWalk({ key, rows }: WalkAttempt): HeartbeatWalk {
  if (rows === undefined) throw new ProjectionDegradedError("canonical run list refused: cursor-stale");
  return { key, heartbeats: rows.flatMap(run => "heartbeatAt" in run.lifecycle ? [Date.parse(run.lifecycle.heartbeatAt)] : []) };
}
function walkRuns(database: AuthorityDatabase, reader: Pick<RunRecordService, "list">, signal?: AbortSignal): WalkAttempt | Promise<WalkAttempt> {
  const key = database.changeKey();
  const rows = listCanonicalRunsInTurns({
    list(request) {
      signal?.throwIfAborted();
      const page = reader.list(request);
      if (page.state === "refused" || sameKey(key, database.changeKey())) return page;
      return { state: "refused", refusal: { reason: "cursor-stale" } };
    },
  }, yieldTurn, 5);
  return rows instanceof Promise ? rows.then(listed => ({ key, rows: listed })) : { key, rows };
}
async function rewalkRuns(database: AuthorityDatabase, reader: Pick<RunRecordService, "list">, signal: AbortSignal | undefined, first: WalkAttempt | Promise<WalkAttempt>): Promise<HeartbeatWalk> {
  let attempt = await first;
  for (let count = 1; attempt.rows === undefined && count < HEARTBEAT_WALK_ATTEMPTS; count += 1) {
    await yieldTurn();
    attempt = await walkRuns(database, reader, signal);
  }
  return heartbeatWalk(attempt);
}
function readRunHeartbeats(database: AuthorityDatabase, reader: Pick<RunRecordService, "list">, signal?: AbortSignal): HeartbeatWalk | Promise<HeartbeatWalk> {
  const attempt = walkRuns(database, reader, signal);
  return attempt instanceof Promise || attempt.rows === undefined ? rewalkRuns(database, reader, signal, attempt) : heartbeatWalk(attempt);
}
async function ownWrite(database: AuthorityDatabase, records: HealthRecords, worker: HealthWorker): Promise<HeartbeatSample | undefined> {
  const before = database.changeKey();
  worker.records.resolve(records);
  const result = await worker.result;
  if ("error" in result) {
    if (result.error === worker.cancelled) return;
    throw result.error;
  }
  const { generation, key: after } = result;
  const entry = heartbeatSamples.get(database);
  if (generation !== before.authorityGeneration + 1 || after.authorityGeneration !== generation) return;
  if (after.totalChanges !== before.totalChanges || after.dataVersion !== before.dataVersion + 1) return;
  if (entry !== undefined && sameKey(entry.key, before)) {
    const advanced = { ...entry, key: after, writerVersion: undefined };
    heartbeatSamples.set(database, advanced);
    return advanced;
  }
}
async function readHeartbeats(database: AuthorityDatabase, reader: Pick<RunRecordService, "list">, options: { sampleLogWriterState?: LogWriterSample; signal?: AbortSignal }) {
  const { sampleLogWriterState, signal } = options;
  const opening = database.changeKey();
  const prior = heartbeatSamples.get(database);
  if (prior !== undefined && sameKey(prior.key, opening)) return prior.heartbeats;
  const writerVersion = sampleLogWriterState === undefined ? undefined : await sampleAt(database, opening, sampleLogWriterState);
  if (prior !== undefined && writerVersion !== undefined && prior.writerVersion === writerVersion && sameOwner(prior.key, opening)) {
    heartbeatSamples.set(database, { ...prior, key: opening });
    return prior.heartbeats;
  }
  const reading = readRunHeartbeats(database, reader, signal);
  const walked = reading instanceof Promise ? await reading : reading;
  heartbeatSamples.set(database, { key: walked.key, writerVersion: sameKey(walked.key, opening) ? writerVersion : undefined, heartbeats: walked.heartbeats });
  return walked.heartbeats;
}
async function readFailedBackups(admission: RuntimeAdmission, root: string, signal?: AbortSignal): Promise<string[]> {
  const files = existsSync(root) ? readdirSync(root).filter(name => name.endsWith(".manifest.json")) : [];
  if (files.length === 0) return [];
  return admission.machine.withDashboardReadProof(() => files.filter(file => {
    signal?.throwIfAborted();
    try {
      readStoppedBackupMembership(admission, join(root, file));
      return false;
    } catch (error) {
      if (signal?.aborted === true) throw error;
      return true;
    }
  }));
}
export async function readNotificationHealth(input: { admission: RuntimeAdmission; database: AuthorityDatabase; reader: Pick<RunRecordService, "list">; stateRoot: string; clock: Clock; signal?: AbortSignal; sampleLogWriterState?: LogWriterSample }): Promise<NotificationHealthReading> {
  const { database, stateRoot, clock, sampleLogWriterState } = input;
  const filesystem = statfsSync(stateRoot, { bigint: true });
  const wal = join(stateRoot, "state.db-wal");
  const heartbeats = await readHeartbeats(database, input.reader, { sampleLogWriterState, signal: input.signal });
  const leaseExpired = heartbeats.some(heartbeatAt => clock.nowMs() - heartbeatAt > 60_000);
  const failedBackups = await readFailedBackups(input.admission, join(stateRoot, "backups", "authority"), input.signal);
  return { freeBytes: Number(filesystem.bavail * filesystem.bsize), walBytes: existsSync(wal) ? statSync(wal).size : 0, failedBackups, leaseExpired };
}
function healthState(concern: z.infer<typeof StorageHealthConcernSchema>) {
  return concern === "backup" ? "failed" as const : "degraded" as const;
}
function healthActive(concern: z.infer<typeof StorageHealthConcernSchema>, reading: NotificationHealthReading, growing: boolean) {
  return concern === "disk-space" ? reading.freeBytes < 1024 ** 3 : concern === "wal-growth" ? growing : concern === "backup" ? reading.failedBackups.length > 0 : reading.leaseExpired;
}
function healthSources({ started, occurrence }: ReturnType<typeof healthOccurrence>, concern: z.infer<typeof StorageHealthConcernSchema>, reading: NotificationHealthReading, published: Set<string>) {
  if (concern === "backup") return reading.failedBackups.filter(file => !published.has(file));
  return started ? [String(occurrence)] : [];
}
function walSamples(prior: { samples: readonly { at: string; bytes: number }[] } | undefined, at: string, bytes: number) {
  return [...(prior?.samples ?? []), { at, bytes }].slice(-3);
}
function walGrowing(samples: { at: string; bytes: number }[]) {
  return samples.length === 3 && samples.every(sample => sample.bytes >= 256 * 1024 * 1024)
    && samples.every((sample, index) => index === 0 || sample.bytes > samples[index - 1].bytes && Date.parse(sample.at) - Date.parse(samples[index - 1].at) >= 60_000);
}
function healthOccurrence(previous: { occurrence: number; active: boolean; createdAt: string } | undefined, active: boolean, at: string) {
  const started = active && previous?.active !== true;
  return { started, createdAt: previous?.createdAt ?? at, occurrence: (previous?.occurrence ?? 0) + (started ? 1 : 0) };
}
type HealthInput = { database: AuthorityDatabase; clock: Clock; inbox: NotificationInbox; read(): Promise<NotificationHealthReading>; signal?: AbortSignal; sampleLogWriterState?: LogWriterSample };
type HealthRecords = z.input<typeof NotificationHealthSchema>[];
type HealthWorker = ReturnType<typeof prepareHealthWrite>;
function prepareHealthWrite({ database, signal }: HealthInput, closures: Set<unknown>, idle: (reason: Error) => boolean) {
  const records = Promise.withResolvers<HealthRecords>(), ready = Promise.withResolvers<void>();
  const controller = new AbortController(), cancelled = new Error("health-observation-stopped");
  const stop = () => {
    if (!controller.signal.aborted) Object.defineProperty(cancelled, "healthCancellation", { value: idle(cancelled) ? "health-prepared-stop" : "health-active-stop" });
    controller.abort(cancelled);
  };
  signal?.addEventListener("abort", stop, { once: true });
  const retain = () => signal?.removeEventListener("abort", stop);
  let unusedClosed = false;
  const result = database.dashboard.writeNotificationHealth(records.promise, controller.signal, () => { unusedClosed = true; }, ready.resolve)
    .catch((error: unknown) => {
      rememberUnprovedSourceClosure(closures, error);
      return { error };
    }).finally(retain);
  async function stopIdle() {
    controller.abort(cancelled);
    const outcome = await result;
    if ("error" in outcome && outcome.error !== cancelled && !unusedClosed) throw outcome.error;
  }
  const startup = signal === undefined ? undefined : Promise.race([ready.promise, result]);
  return { records, result, startup, retain, cancelled, stopIdle, async fail(reason: unknown) {
    controller.abort(reason);
    const outcome = await result;
    if ("error" in outcome && outcome.error !== cancelled && outcome.error !== reason) throw outcome.error;
  } };
}
async function publishHealth(input: HealthInput, worker: HealthWorker, reading: NotificationHealthReading,
  { priorWal, publishedBackups }: { priorWal: Parameters<typeof walSamples>[0]; publishedBackups: Set<string> }) {
  const { database, inbox, clock } = input;
  const at = clock.now().toISOString();
  const samples = walSamples(priorWal, at, reading.walBytes);
  const growing = walGrowing(samples);
  const records: z.input<typeof NotificationHealthSchema>[] = [];
  for (const concern of StorageHealthConcernSchema.options) {
    if (concern === "outbox-stalled") continue;
    const previous = database.authority.notificationHealth.get(concern);
    const active = healthActive(concern, reading, growing);
    const occurrenceInfo = healthOccurrence(previous, active, at);
    const { occurrence, createdAt } = occurrenceInfo;
    const sources = healthSources(occurrenceInfo, concern, reading, publishedBackups);
    for (const source of sources) {
      worker.retain();
      await inbox.publish({ kind: "storage-degraded", concern, state: healthState(concern),
        diagnosticFingerprint: sha256Hex(`notification-health:${concern}`) },
      { identity: sha256Hex(`notification-health:${concern}:${source}`), occurredAt: at });
    }
    records.push({ concern, active, occurrence, observedAt: at, samples: concern === "wal-growth" ? samples : [], createdAt });
  }
  return ownWrite(database, records, worker);
}
function readWalObservation({ database, clock }: HealthInput) {
  const priorWal = database.authority.notificationHealth.get("wal-growth");
  return { priorWal, fresh: priorWal !== undefined && clock.nowMs() - Date.parse(priorWal.observedAt) < 60_000 };
}
async function discoverHealth(input: HealthInput, worker: HealthWorker) {
  try { return await input.read(); }
  catch (error) {
    await worker.fail(error);
    if (input.signal?.aborted) return;
    throw error;
  }
}
export function createNotificationHealthObserver(input: HealthInput) {
  let publishedBackups = new Set<string>();
  let prepared: HealthWorker | undefined;
  const recovery = createHealthAdmissionRecovery(), { closures } = recovery;
  const start = () => prepareHealthWrite(input, closures, reason => prepared?.cancelled === reason);
  return async (mode: "prepare" | "observe" = "observe") => {
    const stopped = () => input.signal?.aborted === true;
    if (recovery.canResume(mode, input.signal)) {
      await recovery.resume();
      prepared = undefined;
    }
    assertSourceClosuresProved(closures);
    if (stopped()) {
      const idle = prepared;
      prepared = undefined;
      return idle?.stopIdle();
    }
    if (mode === "prepare") {
      prepared ??= start();
      return;
    }
    if (readWalObservation(input).fresh) return;
    const worker = prepared ?? start();
    prepared = undefined;
    const reading = await discoverHealth(input, worker);
    if (!reading) return;
    let advanced: HeartbeatSample | undefined;
    try {
      await worker.startup;
      assertSourceClosuresProved(closures);
      if (stopped()) return worker.fail(worker.cancelled);
      const { priorWal, fresh } = readWalObservation(input);
      if (fresh) return worker.fail(worker.cancelled);
      advanced = await publishHealth(input, worker, reading, { priorWal, publishedBackups });
    } catch (error) {
      await worker.fail(error);
      throw error;
    }
    recovery.settled();
    publishedBackups = new Set(reading.failedBackups);
    if (advanced !== undefined && input.sampleLogWriterState !== undefined) {
      advanced.writerVersion = await sampleAt(input.database, advanced.key, input.sampleLogWriterState);
    }
  };
}
