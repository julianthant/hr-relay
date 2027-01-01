import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { it, vi } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import * as witness from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { inspectStoppedStore, requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { ACCEPTANCE, CHILD, WAITING_CHILD, assertFullProof, assertSettlement, countReads, settleCommands } from "../../../support/fixtures/storage/authority-witness-settlement.js";
import { registerProtectedExport, signedPredecessor } from "../../../support/fixtures/storage/stopped-store-witness.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-run-seeds.js";
import { openAuthorityHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";

const nativeWitnessReads = { DatabaseSync, StatementSync };
type Harness = Awaited<ReturnType<typeof openStore>>;

const RESERVED = /command-group child identity requires its parent/u;
const CHANGED = /stopped-store-witness-generation/u;
const LARGE_INPUT = "x".repeat(4_300_000);
const OPEN = [1, 2], FINISHED = 3, DELETED = 4;

const openStore = () => openAuthorityHarness(() => createBoundProfileFixture({ sharedMachine: true }));
const command = () => ({ ...CHILD, commandId: randomUUID() });

function lifecycleOf({ database, clock }: Harness) {
  return new RunRecordService({ database, clock, ids: { uuid: randomUUID },
    publishQueued: () => { throw new Error("unexpected enqueue"); } });
}

function seedRuns(fixture: Harness) {
  const { database, clock } = fixture, now = clock.now().toISOString();
  database.withAuthorityTransaction(({ runs, commands }) => {
    for (const seed of [...OPEN, FINISHED, DELETED]) {
      const run = runRecordOf({ seed, enqueuedAt: now });
      runs.enqueue(seed === FINISHED ? { ...run, input: { ...run.input, raw: { text: LARGE_INPUT } } } : run);
    }
    commands.insert(command());
    commands.insert(command());
  });
  const lifecycle = lifecycleOf(fixture);
  const discard = (seed: number) => {
    const discarded = lifecycle.transition({ commandId: randomUUID(), runId: uuidOf(seed), expectedVersion: 1,
      lifecycle: { state: "terminal", outcome: "discarded", endedAt: now } });
    assert.equal(discarded.state, "applied");
    return discarded.run.version;
  };
  discard(FINISHED);
  const deletion = { commandId: randomUUID(), runId: uuidOf(DELETED), expectedVersion: discard(DELETED) };
  assert.equal(lifecycle.delete(deletion).state, "deleted");
  database.runLifecycle.settleRunDeletionFiles({ runIds: [deletion.runId], commandId: deletion.commandId });
}

function reopen(fixture: Harness) {
  const { path, clock } = fixture;
  const database = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock });
  fixture.replaceClosedDatabase(database);
  return database;
}

function changeStoppedStore(path: string, change: (raw: DatabaseSync) => void) {
  using raw = new DatabaseSync(path);
  change(raw);
}

async function stop({ database, clock, profile }: Harness, lifecycle: RunRecordService) {
  const { admission } = profile;
  const activity = composeProfileActivity({ database, clock, lifecycle, admission,
    supervisor: { snapshot: () => [], stopAll: async () => [] } });
  activity.requestShutdown(admission.profileBinding.profileId);
  await activity.awaitCancellation();
}

const pausedRuns = (database: Harness["database"]) => database.authority.runs.listByPauseState("paused").map(run => run.envelope.runId).sort();

it("keeps the save proof and the reserved ids right from the first save through a stop and a restart", async () => {
  const fixture = await openStore();
  const { path, profile } = fixture;
  const store = storeOwner(profile.admission, profile.admission.profileBinding.profileId);
  let reopened: Harness["database"] | undefined;
  try {
    seedRuns(fixture);
    fixture.closeDatabase();
    const database = reopen(fixture);
    reopened = database;

    assert.deepEqual(await countReads(nativeWitnessReads, () => database.withAuthorityTransaction(({ commands }) => {
      commands.acceptBulk(ACCEPTANCE);
      commands.insert(command());
      commands.insert(command());
    })), { runProofs: 1, writeSummaries: 1, activity: 0, bulkParents: 2, admissions: 0 });
    assertFullProof(nativeWitnessReads, store, path);

    const laterSave = { runProofs: 0, writeSummaries: 0, activity: 0, bulkParents: 1, admissions: 0 };
    assert.deepEqual(await countReads(nativeWitnessReads, () => database.authority.commands.insert(command())), laterSave);
    assertFullProof(nativeWitnessReads, store, path);

    assert.deepEqual(await countReads(nativeWitnessReads, () => database.withAuthorityTransaction(({ commands }) => {
      assert.throws(() => commands.assertIdentity(CHILD), RESERVED);
      assert.equal(commands.insert(CHILD, ACCEPTANCE.bulkCommandId).state, "inserted");
    })), laterSave);
    const beforeRollback = assertFullProof(nativeWitnessReads, store, path);

    const undone = command();
    assert.throws(() => database.withAuthorityTransaction(({ commands }) => {
      commands.insert(undone);
      throw new Error("undo-transaction");
    }), /undo-transaction/u);
    assert.equal(assertFullProof(nativeWitnessReads, store, path), beforeRollback);
    assert.deepEqual(await countReads(nativeWitnessReads, () => {
      assert.equal(database.authority.commands.insert(undone).state, "inserted");
    }), laterSave);
    database.withAuthorityTransaction(({ commands }) => {
      assert.throws(() => commands.insert(WAITING_CHILD), RESERVED);
      commands.insert(command());
    });
    const beforeStop = assertFullProof(nativeWitnessReads, store, path);
    assert.notEqual(beforeStop, beforeRollback);

    const lifecycle = lifecycleOf(fixture);
    assert.deepEqual(await countReads(nativeWitnessReads, () => stop(fixture, lifecycle)), { runProofs: 0, writeSummaries: 0, activity: 1, bulkParents: 1, admissions: 2 });
    assert.deepEqual(pausedRuns(database), OPEN.map(uuidOf));
    assert.notEqual(assertFullProof(nativeWitnessReads, store, path), beforeStop);
    database.close();
    inspectStoppedStore(store, "stop");

    const finished = uuidOf(FINISHED);
    const readUpdatedAt = "SELECT updated_at FROM runs WHERE id=?", writeUpdatedAt = "UPDATE runs SET updated_at=? WHERE id=?";
    let updatedAt = "";
    changeStoppedStore(path, raw => {
      updatedAt = String(raw.prepare(readUpdatedAt).get(finished)?.updated_at);
      raw.prepare(writeUpdatedAt).run("2026-01-01T00:00:00.000Z", finished);
    });
    assert.throws(() => inspectStoppedStore(store, "stop"), CHANGED);
    changeStoppedStore(path, raw => { raw.prepare(writeUpdatedAt).run(updatedAt, finished); });
    inspectStoppedStore(store, "stop");

    const restarted = reopen(fixture);
    reopened = restarted;
    assert.deepEqual(pausedRuns(restarted), OPEN.map(uuidOf));
    assert.deepEqual(await countReads(nativeWitnessReads, () => restarted.withAuthorityTransaction(({ commands }) => {
      assert.throws(() => commands.assertIdentity(WAITING_CHILD), RESERVED);
      commands.insert(command());
    })), { runProofs: 1, writeSummaries: 1, activity: 0, bulkParents: 1, admissions: 0 });
    assertFullProof(nativeWitnessReads, store, path);
    await assertSettlement(nativeWitnessReads, { database: restarted, store, path }, 500);
    restarted.close();
    inspectStoppedStore(store, "stop");

    const intent = { ...WRITE_INTENT_ATTEMPTING, runId: uuidOf(OPEN[0]) };
    changeStoppedStore(path, raw => {
      raw.prepare(`INSERT INTO write_intents (id, system, idempotency_key, idempotency_key_digest, status,
        generation, run_id, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(intent.writeIntentId, intent.system, intent.idempotencyKey, intent.idempotencyKeyDigest, intent.status,
          intent.generation, intent.runId, canonicalJsonStringify(intent), intent.createdAt, intent.updatedAt);
    });
    assert.throws(() => inspectStoppedStore(store, "stop"), CHANGED);
  } finally {
    reopened?.close();
    await fixture.dispose();
  }
});

it("rebuilds the witness at a change-log gap and starts the next save cold", async () => {
  const fixture = await openStore();
  const { database, profile, path } = fixture;
  const store = storeOwner(profile.admission, profile.admission.profileBinding.profileId);
  const begin = vi.spyOn(witness, "beginStoreWitness");
  try {
    seedRuns(fixture);
    const before = assertFullProof(nativeWitnessReads, store, path);
    const gap = await countReads(nativeWitnessReads, () => database.withAuthorityTransaction(({ commands }) => {
      const call = begin.mock.calls.at(-1);
      assert.ok(call);
      const [{ database: raw }, cursor] = call;
      commands.insert(command());
      commands.insert(command());
      assert.equal(raw.prepare("DELETE FROM authority_changes WHERE seq=?").run(cursor + 1).changes, 1);
    }));
    assert.equal(gap.runProofs, 1);
    assert.equal(gap.writeSummaries, 1);
    assert.notEqual(assertFullProof(nativeWitnessReads, store, path), before);
    const save = () => countReads(nativeWitnessReads, () => database.authority.commands.insert(command()));
    assert.equal((await save()).runProofs, 1);
    assertFullProof(nativeWitnessReads, store, path);
    assert.equal((await save()).runProofs, 0);
    assertFullProof(nativeWitnessReads, store, path);
  } finally {
    begin.mockRestore();
    await fixture.dispose();
  }
});

it("settles fresh commands and audits twice on one writer after signed schema 65 v1 conversion", async () => {
  const fixture = await createBoundProfileFixture();
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const image = requireStoreWitness(store, path);
    {
      using raw = new DatabaseSync(path);
      registerProtectedExport(raw, randomUUID());
    }
    const { predecessor, files, replay, startup, expected } = signedPredecessor(fixture, store, image, DatabaseSync);
    assert.equal(predecessor.schemaVersion, 65);
    writeFileSync(files.enrolled, image.profileId);
    replay(predecessor);
    assert.deepEqual(requireStoreWitness(store, path), predecessor);
    startup();
    const current = requireStoreWitness(store, path);
    assert.equal(current.version, 2);
    assert.equal(current.generation, predecessor.generation);
    assert.equal(current.fences, expected);
    assert.equal(current.schemaVersion, 65);
    using database = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock: systemClock });
    assert.deepEqual(requireStoreWitness(store, path), current);
    await assertSettlement(nativeWitnessReads, { database, store, path }, 600, true);
    await assertSettlement(nativeWitnessReads, { database, store, path }, 602);
  } finally { await fixture.close(); }
});

it("reads each changed command and audit once without scanning short or long settled histories", async () => {
  const fixture = await openStore();
  const { database, path, profile } = fixture;
  const store = storeOwner(profile.admission, profile.admission.profileBinding.profileId);
  try {
    seedRuns(fixture);
    let next = 100;
    for (const added of [1, 256]) {
      settleCommands(database, next, added);
      const first = next + added;
      next = first + 2;
      assertFullProof(nativeWitnessReads, store, path);
      await assertSettlement(nativeWitnessReads, { database, store, path }, first);
    }
  } finally {
    await fixture.dispose();
  }
});
