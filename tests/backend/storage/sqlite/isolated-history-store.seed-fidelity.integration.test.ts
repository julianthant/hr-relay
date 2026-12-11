import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { everydayHistory } from "../../../../scripts/seeds/everyday.js";
import { createRunSearchIndex } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { writeCopyHistorySeed, type CopyHistorySeed } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import type { ProfileDatabaseBinding } from "../../../../src/models/profiles/profile.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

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

function checkpointSeed(seed: CopyHistorySeed, mode: "owned" | "foreign" | "malformed"): CopyHistorySeed {
  return { fromDay: seed.fromDay, build(existing) {
    const plan = seed.build(existing);
    const index = plan.runs.findIndex(row => row.run.envelope.workflow === "person-lookup" && row.run.claimGeneration > 0);
    const host = plan.runs[index];
    if (host === undefined) throw new Error("checkpoint host missing");
    const owned = {
      workflowId: host.run.envelope.workflow, itemId: host.run.envelope.itemId, nodeId: "search-person",
      attempt: host.run.envelope.attempt, claimGeneration: host.run.claimGeneration,
      runId: mode === "foreign" ? "00000000-0000-4000-8000-000000000099" : host.run.envelope.runId,
      output: { schemaHash: sha256Hex("relay-copy-seed-checkpoint"), value: { reviewed: true } },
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
    const checkpointPath = writeSeed({ local, root: fixture.stateRoot, binding, name: "checkpoint", seed: checkpointSeed(history, "owned") });
    const checkpointDb = new DatabaseSync(checkpointPath, { readOnly: true });
    try {
      const storedCheckpoint = z.object({ payload_json: z.string() }).parse(checkpointDb.prepare("SELECT payload_json FROM run_checkpoints").get());
      const checkpoint = RunCheckpointRecordSchema.parse(JSON.parse(storedCheckpoint.payload_json));
      expect(checkpoint.workflowId).toBe("person-lookup");
      expect(lookup.some(run => run.envelope.runId === checkpoint.runId)).toBe(true);
    } finally { checkpointDb.close(); }
    expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: "malformed-checkpoint", seed: checkpointSeed(history, "malformed") })).toThrow();
    expect(() => writeSeed({ local, root: fixture.stateRoot, binding, name: "foreign-checkpoint", seed: checkpointSeed(history, "foreign") })).toThrow("copy-seed-checkpoint-owner-mismatch");
  } finally { local.close(); }
}, 120_000);
