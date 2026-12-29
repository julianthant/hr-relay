import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { demoPeople } from "../../../scripts/seeds/everyday-runs.js";
import { interactiveSessionFactory } from "../../../scripts/seeds/interactive-sessions.js";
import { RunRecordService } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { WORK_CONTROL_POLL_MS, runWorkerLoop } from "../../../src/backend/runtime/workers/worker-loop.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { RunResultRecordSchema, terminalEvidenceResult } from "../../../src/models/run/result.js";
import { PersonLookupResultSchema } from "../../../src/models/workflows/person-lookup/result.js";
import { lifecycleCommandId } from "../../../src/rules/commands/lifecycle-command-id.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { sequentialIdFactory } from "../../support/fixtures/phase1f-run-fixtures.js";
import { createWorkerDirectiveTestWorld } from "../../support/helpers/backend/worker-directive-world.js";
import { EXECUTOR_NOW, ManualScheduler } from "../../support/helpers/executor-sessions.js";
import { personLookupQueuedRun, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const ORDINARY_PACE_LIMIT_MS = 5_000;
const world = createWorkerDirectiveTestWorld();
const workspaces: string[] = [];
afterEach(async () => {
  await world.cleanup();
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

function sampleId(name: string): string {
  const person = demoPeople.find(([sampleName]) => sampleName === name);
  assert.ok(person);
  return person[1];
}

const tick = () => new Promise<void>(resolve => { setImmediate(resolve); });

function lookup(search: string) {
  const subject: Readonly<Record<string, string>> = /^\d{8}$/u.test(search) ? { emplId: search } : { name: search };
  const run = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const value = { mode: "search", ...subject, crmCheck: true, keepNonHdh: false, includeCrmDates: true };
  return { ...run, input: { ...run.input, parsed: { ...run.input.parsed, value } } };
}

async function preview() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-interactive-sessions-")));
  workspaces.push(workspace);
  const clock = manualClock(new Date(EXECUTOR_NOW));
  const pace = new ManualScheduler(clock, ORDINARY_PACE_LIMIT_MS);
  const host = new AbortController();
  const factory = interactiveSessionFactory({ clock, signal: host.signal, workflowId: "person-lookup", workspace }, pace);
  const h = await world.loopHarness({ sessions: { ...sessionFactoryHarness({}), factory }, exitWhenIdle: false });
  const { database } = h.authority;
  const lifecycle = new RunRecordService({ database, clock: h.authority.clock, ids: sequentialIdFactory("e"), publishQueued: () => undefined });
  const loop = runWorkerLoop({ ...h.deps });
  const holds = () => pace.pending().filter(timer => timer.deadlineMonotonicMs - clock.monotonicMs() > ORDINARY_PACE_LIMIT_MS);
  const read = (runId: string) => {
    const run = database.authority.runs.get(runId);
    assert.ok(run);
    return run;
  };
  const until = async (condition: () => boolean) => {
    for (let turn = 0; turn < 600; turn++) {
      if (condition()) return;
      for (const timer of h.scheduler.pending()) {
        const delay = timer.deadlineMonotonicMs - h.authority.clock.monotonicMs();
        if (delay === WORK_CONTROL_POLL_MS || delay === h.deps.idleRepollMs) timer.fire();
      }
      await tick();
    }
    assert.fail("The preview run did not reach the expected state");
  };
  return {
    database, lifecycle, holds, read, until,
    start(search: string) {
      const run = lookup(search);
      database.authority.runs.enqueue(run);
      return run.envelope.runId;
    },
    ended: (runId: string, outcome: string) => () => {
      const state = read(runId).lifecycle;
      return state.state === "terminal" && state.outcome === outcome;
    },
    result(runId: string) {
      const stored = database.authority.runResults.get(runId);
      assert.ok(stored);
      return PersonLookupResultSchema.parse(stored.result.value);
    },
    async stop() {
      host.abort(new Error("preview closed"));
      h.stop.abort(new Error("preview closed"));
      await loop;
    },
  };
}

it.each([
  { search: "10000001", emplId: "10000001", name: "Synthetic Sam" },
  { search: "Sam, Synthetic", emplId: "10000001", name: "Synthetic Sam" },
  { search: "10000042", emplId: "10000042", name: "Synthetic Morgan" },
  { search: "10873698", emplId: "10873698", name: "Synthetic Guest" },
  { search: "Lee, Jordan", emplId: "10000022", name: "Synthetic Guest" },
])("finishes an ordinary lookup of $search as $name with matching UCPath and CRM facts", async ({ search, emplId, name }) => {
  const app = await preview();
  try {
    const runId = app.start(search);
    await app.until(app.ended(runId, "done"));
    const { activeStatus, crmDates } = app.result(runId);
    assert.equal(activeStatus.state, "active");
    assert.equal(activeStatus.details.name, name);
    assert.equal(activeStatus.details.eid, emplId);
    assert.equal(activeStatus.details.crm, "Found");
    assert.ok(crmDates.state === "included");
    assert.equal(crmDates.dates.emplId, emplId);
    assert.equal(crmDates.dates.employmentDate, "2026-09-01");
    assert.deepEqual(app.database.authority.failures.listByRun(runId), []);
  } finally { await app.stop(); }
});

it.each(["10000123", "Synthetic Nobody"])("finishes the absent person %s as not found without reading CRM dates", async search => {
  const app = await preview();
  try {
    const runId = app.start(search);
    await app.until(app.ended(runId, "done"));
    const { activeStatus, crmDates } = app.result(runId);
    assert.equal(activeStatus.state, "not-found");
    assert.equal(activeStatus.details.crm, "Not found");
    assert.equal(crmDates.state, "not-requested");
  } finally { await app.stop(); }
});

it("holds the slow person until the worker acknowledges a stored cancel request", async () => {
  const app = await preview();
  try {
    const runId = app.start(sampleId("Synthetic Dana"));
    await app.until(() => app.holds().length === 1);
    const held = app.read(runId);
    assert.equal(held.lifecycle.state, "running");
    const requested = app.lifecycle.transition({
      commandId: lifecycleCommandId("fixture-cancel-request", runId), runId, expectedVersion: held.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: EXECUTOR_NOW },
    });
    assert.equal(requested.state, "applied");
    assert.equal(app.read(runId).cancelRequested, true);
    assert.equal(app.read(runId).lifecycle.state, "running");
    await app.until(app.ended(runId, "cancelled"));
    assert.equal(app.holds().length, 0);
    const cancelled = app.read(runId);
    assert.deepEqual(cancelled.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: EXECUTOR_NOW });
    assert.equal(cancelled.completion, undefined);
    assert.deepEqual(app.database.authority.failures.listByRun(runId), []);
    const commandId = lifecycleCommandId("cancel", { runId, generation: held.claimGeneration });
    const command = app.database.authority.lifecycleJournal.getCommand(commandId);
    const audit = app.database.authority.lifecycleJournal.findAuditByCommand(commandId);
    assert.ok(command !== undefined && "kind" in command && command.kind === "run-lifecycle");
    assert.ok(audit !== undefined && "kind" in audit && audit.kind === "run-lifecycle");
    assert.equal(command.operation, "terminalize");
    assert.deepEqual(audit.request, command);
    assert.deepEqual(audit.result, { kind: "run", runId, appliedVersion: cancelled.version,
      terminal: { outcome: "cancelled", endedAt: EXECUTOR_NOW } });
    const stored = RunResultRecordSchema.parse(app.database.authority.runResults.get(runId));
    assert.deepEqual(terminalEvidenceResult(stored), {
      kind: "lifecycle-evidence", outcome: "cancelled", commandId, auditId: audit.auditId,
      requestFingerprint: command.requestFingerprint, appliedVersion: cancelled.version,
    });
    const { envelope } = cancelled;
    assert.deepEqual([stored.runId, stored.attempt, stored.workflowId, stored.descriptorVersion,
      stored.contractFingerprint, stored.configFingerprint, stored.configSnapshotId, stored.createdAt],
    [runId, envelope.attempt, envelope.workflow, envelope.descriptorVersion,
      envelope.contractFingerprint, envelope.configFingerprint, envelope.configSnapshotId, EXECUTOR_NOW]);
    assert.deepEqual(stored.dependencies, []);
    assert.equal(PersonLookupResultSchema.safeParse(stored.result.value).success, false);
    assert.deepEqual(app.database.authority.runResults.getSettlement(runId, cancelled.version), { run: cancelled, result: stored });

    const next = app.start("10000001");
    await app.until(app.ended(next, "done"));
  } finally { await app.stop(); }
});

it("pauses the slow person during CRM and resumes from the finished UCPath search", async () => {
  const app = await preview();
  try {
    const runId = app.start(sampleId("Synthetic Dana"));
    await app.until(() => app.holds().length === 1);
    app.holds()[0]?.fire();
    const { workflow, itemId } = app.read(runId).envelope;
    const searched = () => app.database.authority.runCheckpoints.latest(workflow, itemId, "searching");
    await app.until(() => searched() !== undefined && app.holds().length === 1);
    assert.equal(app.lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: app.read(runId).version }).state, "applied");
    assert.equal(app.read(runId).pause?.state, "requested");
    await app.until(() => app.read(runId).lifecycle.state === "queued" && app.read(runId).pause?.state === "paused");
    assert.equal(app.holds().length, 0);
    assert.equal(app.lifecycle.resumePaused({ commandId: randomUUID(), runId, expectedVersion: app.read(runId).version }).state, "applied");
    await app.until(() => app.holds().length === 1);
    app.holds()[0]?.fire();
    await app.until(app.ended(runId, "done"));
    assert.equal(app.result(runId).activeStatus.details.name, "Synthetic Dana");
  } finally { await app.stop(); }
});

it("fails the retry person's first lookup without an automatic retry and finishes the next run", async () => {
  const app = await preview();
  try {
    const failed = app.start(sampleId("Synthetic Ivy"));
    await app.until(app.ended(failed, "failed"));
    assert.deepEqual(app.database.authority.failures.listByRun(failed).map(failure => failure.code), ["PERSON_LOOKUP_UCPATH_SEARCH_FAILED"]);

    const retried = app.start(sampleId("Synthetic Ivy"));
    await app.until(app.ended(retried, "done"));
    assert.equal(app.result(retried).activeStatus.details.name, "Synthetic Ivy");
    assert.ok(app.ended(failed, "failed")());
  } finally { await app.stop(); }
});
