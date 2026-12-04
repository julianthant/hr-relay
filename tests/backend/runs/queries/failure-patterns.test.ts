import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { queryFailurePatterns, type FailurePatternInput } from "../../../../src/backend/runs/queries/failure-patterns.js";
import { readFailurePatternPage } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../src/models/dashboard/projection.js";
import { ErrorCatalogCodeSchema } from "../../../../src/models/failures/error-catalog.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";

const workflow = "separations", now = Date.parse("2026-11-08T17:00:00Z");
const descriptor = DESCRIPTORS.find(entry => entry.id === workflow);
assert.ok(descriptor);
const step = descriptor.timeline.find(entry => entry.nodes.length >= 2);
assert.ok(step);
const [first, second] = step.nodes;
const runId = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

function store() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, outcome TEXT, workflow TEXT, local_day TEXT, dry_run INTEGER, version INTEGER, run_number INTEGER, lifecycle_json TEXT);
    CREATE TABLE run_search (run_id TEXT PRIMARY KEY, state TEXT, local_day TEXT, workflow TEXT, dry_run INTEGER, source_version INTEGER, failure_code TEXT, subject TEXT);
    CREATE INDEX run_search_state_idx ON run_search(state,local_day,run_id);
    CREATE TABLE run_failures (id TEXT PRIMARY KEY, run_id TEXT, code TEXT, created_at TEXT, payload_json TEXT);
  `);
  const addRun = db.prepare("INSERT INTO runs VALUES (?, 'failed', ?, ?, ?, 5, ?, ?)");
  const indexRun = db.prepare("INSERT INTO run_search VALUES (?, 'failed', ?, ?, ?, 5, ?, 'Private fixture subject')");
  const addFailure = db.prepare("INSERT INTO run_failures VALUES (?, ?, ?, ?, ?)");
  return {
    close: () => db.close(),
    seed(number: number, failedAt: string, options: { nodeId?: string; workflow?: string; dryRun?: boolean; code?: string; enqueuedAt?: string } = {}) {
      const { nodeId = first.id, workflow: owner = workflow, dryRun = false, code = "UNEXPECTED_PAGE_STATE", enqueuedAt = failedAt } = options;
      const id = runId(number), failureId = runId(number + 100_000), day = searchPartitionDay(new Date(enqueuedAt));
      addRun.run(id, owner, day, Number(dryRun), number, JSON.stringify({ lifecycle: { failureId } }));
      indexRun.run(id, day, owner, Number(dryRun), code);
      addFailure.run(failureId, id, code, failedAt, JSON.stringify({ nodeId, summary: "Private fixture failure details" }));
    },
    read(input: FailurePatternInput) {
      const query = queryFailurePatterns({ readFailurePatternPage: (through, after) => readFailurePatternPage(db, false, through, after) },
        input, now, id => DESCRIPTORS.find(entry => entry.id === id));
      let result = query.next();
      while (!result.done) result = query.next();
      return result.value;
    },
  };
}

it("counts failures by Pacific occurrence day, including old starts and distinct dry runs", () => {
  const db = store();
  try {
    db.seed(1, "2026-11-08T10:00:00Z", { enqueuedAt: "2026-09-01T16:00:00Z" });
    db.seed(2, "2026-11-08T11:00:00Z", { nodeId: second.id });
    db.seed(3, "2026-11-07T18:00:00Z");
    db.seed(4, "2026-11-02T08:00:00Z");
    db.seed(5, "2026-11-02T07:59:59Z");
    db.seed(6, "2026-10-10T07:00:00Z");
    db.seed(7, "2026-10-10T06:59:59Z");
    db.seed(8, "2026-11-08T12:00:00Z", { dryRun: true });
    db.seed(9, "2026-11-08T13:00:00Z", { workflow: "person-lookup", nodeId: "unknown-node" });
    db.seed(10, "2026-11-05T15:00:00Z", { code: "INPUT_INVALID" });
    db.seed(11, "2026-11-08T18:00:00Z");

    const today = db.read({ workflow, range: "today" });
    assert.deepEqual(today.groups.map(group => [group.step, group.code, group.dryRun, group.count]),
      [[step.label, "UNEXPECTED_PAGE_STATE", false, 2], [step.label, "UNEXPECTED_PAGE_STATE", true, 1]]);
    assert.deepEqual(today.groups[0]?.runs.map(run => [run.runId, run.day]), [[runId(2), "2026-11-08"], [runId(1), "2026-09-01"]]);
    assert.deepEqual([today.live, today.dry], [2, 1]);
    const week = db.read({ workflow, range: 7 });
    assert.deepEqual(week.groups.map(group => [group.code, group.dryRun, group.count]),
      [["UNEXPECTED_PAGE_STATE", false, 4], ["ERROR_CATALOG_CODE_UNREGISTERED", false, 1], ["UNEXPECTED_PAGE_STATE", true, 1]]);
    assert.deepEqual(week.groups[0]?.runs.map(run => run.runId), [runId(2), runId(1), runId(3)]);
    const month = db.read({ workflow: null, range: 30 });
    assert.deepEqual([month.live, month.dry], [8, 1]);
    assert.equal(month.groups[0]?.count, 6);
    assert.ok(month.groups.some(group => group.workflow === "person-lookup" && group.step === "Step unavailable"));
    assert.deepEqual(db.read({ workflow: "onboarding", range: 30 }), { groups: [], live: 0, dry: 0, more: false });
  } finally { db.close(); }
});

it("counts all groups across pages and returns the ten largest with three examples each", () => {
  const db = store();
  try {
    const runs = 120;
    const codes = ErrorCatalogCodeSchema.options.slice(0, 12);
    for (let index = 0; index < runs; index++) {
      const at = new Date(now - Math.floor(index / 100) * 86_400_000).toISOString();
      db.seed(index + 1, at, { code: codes[index % 12] });
    }
    const result = db.read({ workflow: null, range: 30 });
    assert.deepEqual([result.live, result.dry, result.groups.length, result.more], [runs, 0, 10, true]);
    assert.ok(result.groups.every(group => group.count === 10 && group.runs.length === 3));
  } finally { db.close(); }
});

it("groups retired workflows under the neutral identity and preserves registered groups and example links", () => {
  const db = store();
  try {
    db.seed(1, "2026-11-08T10:00:00Z", { workflow: "retired-workflow", enqueuedAt: "2026-09-01T16:00:00Z" });
    db.seed(2, "2026-11-08T11:00:00Z", { workflow: "other-retired-workflow" });
    db.seed(3, "2026-11-08T12:00:00Z");
    const result = db.read({ workflow: null, range: "today" });
    assert.deepEqual([result.live, result.dry], [3, 0]);
    assert.deepEqual(result.groups.map(group => [group.workflow, group.workflowLabel, group.step, group.count]), [
      ["unavailable-workflow", UNAVAILABLE_WORKFLOW_LABEL, "Step unavailable", 2],
      [workflow, descriptor.label, step.label, 1],
    ]);
    assert.deepEqual(result.groups[0]?.runs.map(({ runId, day, number, version }) => [runId, day, number, version]), [
      [runId(2), "2026-11-08", 2, 5], [runId(1), "2026-09-01", 1, 5],
    ]);
    assert.deepEqual(db.read({ workflow: "unavailable-workflow", range: "today" }).groups, result.groups.slice(0, 1));
    assert.deepEqual(db.read({ workflow: "retired-workflow", range: "today" }).groups, []);
  } finally { db.close(); }
});
