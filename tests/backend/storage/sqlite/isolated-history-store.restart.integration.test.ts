import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { checkStagedHistory, historyArchivePath } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { ConfigSnapshotIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

const clock = manualClock(new Date("2026-11-25T12:00:00.000Z"));
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);
type World = Awaited<ReturnType<typeof openCurrentWorld>>;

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
  const backup = await takeBackup(source);
  const refresh = () => importIsolatedProfileData(copy.admission, copy.database, { source: {
    manifestPath: backup.manifestPath, binding: source.admission.profileBinding,
  }, destination: copy.admission.profileBinding }, clock);
  await refresh();
  expect(copy.database.dashboardHistory().authority.runs.get(archived.runId)?.lifecycle.state).toBe("terminal");
  const localRun = runRecordOf({ seed: 888, enqueuedAt: clock.now().toISOString() });
  localRun.envelope.itemId = archived.itemId;
  const local = recordFirstCheckpoint(copy, localRun, "copy result");
  expect(() => checkStagedHistory(copy.authorityPath, historyArchivePath(copy.stateRoot), copy.admission.profileBinding))
    .toThrow("isolated-history-local-id-collision: run_checkpoints");

  // Reopen the committed state at the crash boundary, before the run can settle.
  copy.closeDatabase();
  const reopened = AuthorityDatabase.open(copy.admission, {
    path: copy.authorityPath, busyTimeoutMs: 250, migrationOwner: "isolated-history-restart",
  }, clock, undefined, undefined, undefined, copy.credentials);
  cleanups.push(() => { reopened.close(); });
  expect(reopened.authority.runs.get(local.runId)?.lifecycle.state).toBe("claimed");

  const history = reopened.dashboardHistory().authority;
  for (const checkpoint of [archived, local]) {
    expect(history.runCheckpoints.listByRunAttempt(checkpoint.workflowId, checkpoint.itemId, checkpoint.runId, 1)).toEqual([checkpoint]);
    const events = history.timelineEvents.page({ runId: checkpoint.runId });
    expect(events.filter(event => event.payload.kind === "checkpoint-recorded")).toHaveLength(1);
  }
});
