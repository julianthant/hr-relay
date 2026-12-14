import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { checkStagedHistory, historyArchivePath } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { timelineCheckpointReference, type TimelineRepository } from "../../../../src/models/events/timeline.js";
import { ConfigSnapshotIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";
import { testProcessImport } from "../../../support/compiled-process.js";

const clock = manualClock(new Date("2026-11-25T12:00:00.000Z"));
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);
type World = Awaited<ReturnType<typeof openCurrentWorld>>;

function reconcileLogs(world: World) {
  const logs = openLogDatabases(world.authorityPath, world.stateRoot);
  try { logs.reconcile(true); } finally { logs.close(); }
}

function recordedCheckpoint(timeline: Pick<TimelineRepository, "page">, checkpoint: ReturnType<typeof recordFirstCheckpoint>) {
  const publications = timeline.page({ runId: checkpoint.runId }).filter(row => row.payload.kind === "checkpoint-recorded");
  expect(publications).toHaveLength(1);
  const [event] = publications;
  expect(event?.payload).toMatchObject({ kind: "checkpoint-recorded", checkpoint: timelineCheckpointReference(checkpoint) });
  if (event === undefined) throw new Error("checkpoint publication missing");
  return event;
}

function seedPreviousLogPrefix(copy: World, archived: ReturnType<typeof recordedCheckpoint>) {
  using log = new DatabaseSync(join(copy.stateRoot, "timeline.db"));
  const restored = log.prepare(`UPDATE timeline_events SET id=?, payload_json=json_set(payload_json,'$.eventId',?)
    WHERE run_id=? AND kind='checkpoint-recorded'`).run(archived.eventId, archived.eventId,
    archived.scope.kind === "run" ? archived.scope.runId : null);
  expect(restored.changes).toBe(1);
  log.exec("UPDATE log_position SET history=substr(history,instr(history,':')+1) WHERE id=1");
}

async function recordBeforeLogProcessCrash(copy: World, commit: () => ReturnType<typeof recordFirstCheckpoint>) {
  const module = new URL("../../../../src/backend/storage/sqlite/profile-local-databases.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", `
    import { openLogDatabases } from ${JSON.stringify(module)};
    const logs = openLogDatabases(process.argv[1], process.argv[2]);
    process.on("disconnect", () => logs.close());
    process.send("open");
  `, copy.authorityPath, copy.stateRoot], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = once(child, "close");
  try {
    const ready = await Promise.race([once(child, "message"), closed]);
    expect(ready[0]).toBe("open");
    const checkpoint = commit();
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await closed).toEqual([null, "SIGKILL"]);
    return checkpoint;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

function recordFirstCheckpoint(world: World, run: ReturnType<typeof runRecordOf>, result: string) {
  const { database } = world;
  const { runId, workflow, itemId, descriptorVersion, contractFingerprint } = run.envelope;
  const now = clock.now().toISOString();
  const worker = database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, workflow, 1, now));
  database.authority.runs.enqueue(run);
  const claim = database.authority.runs.claimNext({ workflow, workerId: worker.workerId, now });
  if (claim.state !== "claimed") throw new Error("checkpoint fixture could not claim the run");
  return database.authority.runCheckpoints.insert({
    workflowId: workflow, itemId, nodeId: "search-person", runId, attempt: 1,
    claimGeneration: claim.run.claimGeneration, descriptorVersion, contractFingerprint,
    output: { schemaHash: HASH_A, value: result }, implFingerprint: HASH_A, provenance: [], writtenAt: now,
  }).record;
}

it("reopens both histories after the copy stops mid-run with a checkpoint for an imported item", async () => {
  const source = await openCurrentWorld(), copy = await openCurrentWorld();
  const sourceConfig = ConfigSnapshotIdSchema.parse(randomUUID());
  source.database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId: sourceConfig });
  copy.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const archivedRun = runRecordOf({ seed: 887, enqueuedAt: clock.now().toISOString() });
  archivedRun.envelope.configSnapshotId = sourceConfig;
  const archived = recordFirstCheckpoint(source, archivedRun, "imported result");
  reconcileLogs(source);
  const backup = await takeBackup(source);
  const refresh = () => importIsolatedProfileData(copy.admission, copy.database, { source: {
    manifestPath: backup.manifestPath, binding: source.admission.profileBinding,
  }, destination: copy.admission.profileBinding }, clock);
  await refresh();
  reconcileLogs(copy);
  seedPreviousLogPrefix(copy, recordedCheckpoint(source.database.authority.timelineEvents, archived));
  expect(copy.database.history.dashboardHistory().authority.runs.get(archived.runId)?.lifecycle.state).toBe("terminal");
  const localRun = runRecordOf({ seed: 888, enqueuedAt: clock.now().toISOString() });
  localRun.envelope.itemId = archived.itemId;
  const local = await recordBeforeLogProcessCrash(copy, () => recordFirstCheckpoint(copy, localRun, "copy result"));
  expect(() => checkStagedHistory(copy.authorityPath, historyArchivePath(copy.stateRoot), copy.admission.profileBinding))
    .toThrow("isolated-history-local-id-collision: run_checkpoints");

  copy.closeDatabase();
  const reopened = AuthorityDatabase.open(copy.admission, {
    path: copy.authorityPath, busyTimeoutMs: 250, migrationOwner: "isolated-history-restart",
  }, clock, undefined, undefined, undefined, copy.credentials);
  cleanups.push(() => { reopened.close(); });
  expect(reopened.authority.runs.get(local.runId)?.lifecycle.state).toBe("claimed");

  const history = reopened.history.dashboardHistory().authority;
  for (const checkpoint of [archived, local]) {
    expect(history.runCheckpoints.listByRunAttempt(checkpoint.workflowId, checkpoint.itemId, checkpoint.runId, 1)).toEqual([checkpoint]);
    const { workflowId, itemId, nodeId, attempt, claimGeneration, runId } = checkpoint;
    expect(history.runCheckpoints.get({ workflowId, itemId, nodeId, attempt, claimGeneration, runId })).toEqual(checkpoint);
    expect(history.runCheckpoints.latest(workflowId, itemId, nodeId, runId)).toEqual(checkpoint);
    expect(history.runCheckpoints.listByItem(workflowId, itemId, runId)).toEqual([checkpoint]);
    const event = recordedCheckpoint(history.timelineEvents, checkpoint);
    expect(history.timelineEvents.get(event.eventId, runId)).toEqual(event);
    expect(history.timelineEvents.get(event.eventId, randomUUID())).toBeUndefined();
  }
  expect(() => history.runCheckpoints.get({ workflowId: local.workflowId, itemId: local.itemId, nodeId: local.nodeId, attempt: 1, claimGeneration: 1 }))
    .toThrow("isolated-history-checkpoint-owner-required");
  expect(history.runCheckpoints.get({ workflowId: local.workflowId, itemId: local.itemId, nodeId: local.nodeId, attempt: 1, claimGeneration: 1, runId: randomUUID() })).toBeUndefined();

  reconcileLogs(copy);
  const timeline = openTimelineLogReader(copy.stateRoot, copy.admission.profileBinding, 250);
  try {
    const mirrored = recordedCheckpoint(timeline, archived);
    const native = recordedCheckpoint(timeline, local);
    expect(native.eventId).toBe(recordedCheckpoint(history.timelineEvents, local).eventId);
    expect(mirrored.eventId).not.toBe(native.eventId);
    reconcileLogs(copy);
    expect(recordedCheckpoint(timeline, archived)).toEqual(mirrored);
    expect(recordedCheckpoint(timeline, local)).toEqual(native);
  } finally { timeline.close(); }
});
