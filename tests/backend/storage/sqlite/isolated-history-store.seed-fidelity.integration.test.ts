import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { everydayHistory } from "../../../../scripts/seeds/everyday.js";
import { createRunSearchIndex } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { writeCopyHistorySeed, writeHistoryArchive, type CopyHistorySeed } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import type { ProfileDatabaseBinding } from "../../../../src/models/profiles/profile.js";
import { CompareReferenceFields } from "../../../../src/models/processing/workbooks/reference-fields.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

const NOW = new Date("2026-11-24T20:00:00.000Z");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Plan = ReturnType<CopyHistorySeed["build"]>;
type SeedRun = Plan["runs"][number];

function writeSeed(input: { local: DatabaseSync; root: string; binding: ProfileDatabaseBinding; name: string; seed: CopyHistorySeed }) {
  const path = join(input.root, "files", `${input.name}.sqlite`);
  writeCopyHistorySeed(input.local, path, input.binding, false, input.seed);
  return path;
}

function edited(seed: CopyHistorySeed, edit: (row: SeedRun) => SeedRun): CopyHistorySeed {
  return { fromDay: seed.fromDay, build(existing) {
    const plan = seed.build(existing);
    return { ...plan, runs: plan.runs.map(edit) };
  } };
}

function checkpointSeed(seed: CopyHistorySeed, mode: "owned" | "replacement" | "foreign" | "wrong-item" | "wrong-attempt" | "malformed"): CopyHistorySeed {
  return { fromDay: seed.fromDay, build(existing) {
    const plan = seed.build(existing);
    const index = plan.runs.findIndex(row => row.run.envelope.workflow === "person-lookup" && row.run.claimGeneration > 0);
    const host = plan.runs[index];
    if (host === undefined) throw new Error("checkpoint host missing");
    const owned = {
      workflowId: host.run.envelope.workflow, nodeId: "search-person",
      itemId: mode === "wrong-item" ? "00000000-0000-4000-8000-000000000098" : host.run.envelope.itemId,
      attempt: mode === "wrong-attempt" ? host.run.envelope.attempt + 1 : host.run.envelope.attempt,
      claimGeneration: host.run.claimGeneration,
      runId: mode === "foreign" ? "00000000-0000-4000-8000-000000000099" : host.run.envelope.runId,
      output: { schemaHash: sha256Hex("relay-copy-seed-checkpoint"), value: { reviewed: mode !== "replacement" } },
      descriptorVersion: host.run.envelope.descriptorVersion, contractFingerprint: host.run.envelope.contractFingerprint,
      implFingerprint: host.run.envelope.contractFingerprint, provenance: [], writtenAt: host.run.updatedAt,
    };
    return { ...plan, runs: plan.runs.map((row, rowIndex) => rowIndex === index ? { ...row, checkpoints: [mode === "malformed" ? {} : owned] } : row) };
  } };
}

function readRuns(path: string): RunRecord[] {
  const archive = new DatabaseSync(path, { readOnly: true });
  try { return archive.prepare("SELECT * FROM runs").all().map(row => runRecordFromRow(row)); }
  finally { archive.close(); }
}

function readCheckpoints(path: string) {
  using archive = new DatabaseSync(path, { readOnly: true });
  return archive.prepare("SELECT payload_json FROM run_checkpoints ORDER BY id").all().map(row =>
    RunCheckpointRecordSchema.parse(JSON.parse(z.string().parse(row.payload_json))));
}

function recordArchivedCheckpoint(database: Awaited<ReturnType<typeof openBoundDatabaseFixture>>["database"]) {
  const now = NOW.toISOString();
  const run = runRecordOf({ seed: 889, enqueuedAt: now });
  const { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const worker = database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, workflow, 1, now));
  database.authority.runs.enqueue(run);
  const claim = database.authority.runs.claimNext({ workflow, workerId: worker.workerId, now });
  if (claim.state !== "claimed") throw new Error("checkpoint fixture could not claim the run");
  return database.authority.runCheckpoints.insert({
    workflowId: workflow, itemId, nodeId: "search-person", runId, attempt,
    claimGeneration: claim.run.claimGeneration, descriptorVersion, contractFingerprint,
    output: { schemaHash: HASH_A, value: "archived result" }, implFingerprint: HASH_A, provenance: [], writtenAt: now,
  }).record;
}

function searchMorgan(path: string, local: DatabaseSync) {
  const archive = new DatabaseSync(path);
  try {
    archive.exec("CREATE TABLE database_states (id INTEGER PRIMARY KEY, authority_generation INTEGER NOT NULL, search_generation INTEGER, search_state TEXT NOT NULL)");
    const generation = z.object({ authority_generation: z.number() }).parse(local.prepare("SELECT authority_generation FROM database_states WHERE id=1").get()).authority_generation;
    archive.prepare("INSERT INTO database_states (id, authority_generation, search_generation, search_state) VALUES (1, ?, ?, 'ready')").run(generation, generation);
    return createRunSearchIndex(archive).search({ q: "Morgan", scope: "subject", facets: { workflow: "person-lookup" }, limit: 20 }, generation);
  } finally { archive.close(); }
}

it("indexes Morgan, stores real headless write-free runs, and refuses the other copy-seed cases", async () => {
  const fixture = await openBoundDatabaseFixture("copy-seed-fidelity", manualClock(NOW));
  cleanups.push(() => fixture.close());
  const binding = fixture.profile.admission.profileBinding;
  mkdirSync(join(fixture.stateRoot, "files"), { recursive: true, mode: 0o700 });
  const local = new DatabaseSync(fixture.path, { readOnly: true });
  try {
    const history = everydayHistory(NOW, binding.profileId);
    const stored = writeSeed({ local, root: fixture.stateRoot, binding, name: "everyday", seed: history });
    const runs = readRuns(stored);
    const lookup = runs.filter(run => run.envelope.workflow === "person-lookup");
    expect(lookup.length).toBeGreaterThan(0);
    expect(lookup.every(run => run.envelope.dryRun === false && run.envelope.browserMode === "headless")).toBe(true);
    expect(lookup.some(run => run.displayName === "Synthetic Morgan")).toBe(true);
    const page = searchMorgan(stored, local);
    expect(page.totalMatches).toBeGreaterThan(0);
    expect(page.rows.every(row => row.record.envelope.workflow === "person-lookup" && row.record.envelope.dryRun === false
      && row.record.envelope.browserMode === "headless" && row.metadata.subject.state === "available" && row.metadata.subject.value.includes("Morgan"))).toBe(true);
    const realSeparations = edited(history, row => row.run.envelope.workflow === "separations" && row.write === undefined
      ? { ...row, run: RunRecordSchema.parse({ ...row.run, envelope: { ...row.run.envelope, dryRun: false } }) } : row);
    expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: "real-separations", seed: realSeparations })).toThrow("copy-seed-run-invalid");
    expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: "bare-name", seed: edited(history, row => row.run.displayName === "Synthetic Morgan"
      ? { ...row, run: RunRecordSchema.parse({ ...row.run, displayName: "Morgan" }) } : row) })).toThrow("copy-seed-run-invalid");
    expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: "dry-write", seed: edited(history, row => row.write === undefined ? row
      : { ...row, run: RunRecordSchema.parse({ ...row.run, envelope: { ...row.run.envelope, dryRun: true } }) }) })).toThrow("copy-seed-run-invalid");
    expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: "malformed-checkpoint", seed: checkpointSeed(history, "malformed") })).toThrow();
  } finally { local.close(); }
}, 120_000);

it.each(["foreign", "wrong-item", "wrong-attempt"] as const)("refuses a schema-valid %s checkpoint owner", async mode => {
  const fixture = await openBoundDatabaseFixture("copy-seed-checkpoint-owner", manualClock(NOW));
  cleanups.push(() => fixture.close());
  const binding = fixture.profile.admission.profileBinding;
  mkdirSync(join(fixture.stateRoot, "files"), { recursive: true, mode: 0o700 });
  using local = new DatabaseSync(fixture.path, { readOnly: true });
  const seed = checkpointSeed(everydayHistory(NOW, binding.profileId), mode);
  expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: mode, seed })).toThrow("copy-seed-checkpoint-owner-mismatch");
}, 120_000);

it("replaces and removes seed checkpoints while preserving imported checkpoints", async () => {
  const fixture = await openBoundDatabaseFixture("copy-seed-checkpoint-refresh", manualClock(NOW));
  cleanups.push(() => fixture.close());
  const binding = fixture.profile.admission.profileBinding;
  const imported = recordArchivedCheckpoint(fixture.database);
  const path = join(fixture.stateRoot, "checkpoint-refresh.sqlite");
  using local = new DatabaseSync(fixture.path, { readOnly: true });
  writeHistoryArchive(local, path, binding, { at: IsoInstantSchema.parse(NOW.toISOString()) });

  const history = everydayHistory(NOW, binding.profileId);
  writeCopyHistorySeed(local, path, binding, true, checkpointSeed(history, "owned"));
  const checkpoints = readCheckpoints(path);
  const seeded = checkpoints.find(checkpoint => checkpoint.runId !== imported.runId && checkpoint.nodeId === "search-person");
  if (seeded === undefined) throw new Error("test seed checkpoint missing");
  const runs = readRuns(path);
  const retained = checkpoints.filter(checkpoint => checkpoint !== seeded);
  const reviews = retained.filter(checkpoint => checkpoint.runId !== imported.runId);
  const review = reviews.find(({ workflowId, output }) =>
    workflowId === "person-lookup" && CompareReferenceFields.output.parse(output.value).review === true);
  const waiting = runs.filter(run => run.lifecycle.state === "parked-gate" && run.envelope.runId !== imported.runId);
  expect(retained).toHaveLength(reviews.length + 1);
  expect(retained).toContainEqual(imported);
  expect(runs.find(run => run.envelope.runId === review?.runId)).toMatchObject({
    displayName: "Synthetic Casey", envelope: { workflow: "person-lookup" }, lifecycle: { state: "parked-gate" },
  });
  const comparisons = reviews.map(({ runId, output }) => ({ runId, ...CompareReferenceFields.output.parse(output.value) }));
  const waitingIds = waiting.map(run => run.envelope.runId).sort();
  expect(comparisons.filter(({ review }) => review === true).map(({ runId }) => runId).sort()).toEqual(waitingIds);
  expect(comparisons.filter(({ captured }) => captured !== null).map(({ runId }) => runId).sort()).toEqual(waitingIds);
  expect(comparisons.every(({ runId }) => waitingIds.includes(runId))).toBe(true);
  expect(waiting.every(run => run.displayName === "Synthetic Casey")).toBe(true);
  expect(waiting.map(run => run.envelope.workflow)).toContain("person-lookup");
  expect(seeded).toMatchObject({ workflowId: "person-lookup", output: { value: { reviewed: true } } });
  expect(runs.some(run => run.envelope.runId === seeded.runId)).toBe(true);

  writeCopyHistorySeed(local, path, binding, true, checkpointSeed(history, "replacement"));
  const refreshed = readCheckpoints(path);
  expect(refreshed).toHaveLength(retained.length + 1);
  expect(refreshed.filter(checkpoint => checkpoint.runId !== seeded.runId || checkpoint.nodeId !== seeded.nodeId)).toEqual(retained);
  expect(refreshed.find(checkpoint => checkpoint.runId === seeded.runId && checkpoint.nodeId === seeded.nodeId)?.output.value).toEqual({ reviewed: false });

  writeCopyHistorySeed(local, path, binding, true, history);
  expect(readRuns(path).some(run => run.envelope.runId === seeded.runId)).toBe(true);
  expect(readCheckpoints(path)).toEqual(retained);
}, 120_000);
