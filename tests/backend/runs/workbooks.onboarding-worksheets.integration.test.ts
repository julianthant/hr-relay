import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { authenticateOnboardingRosterChoice, createRunWorkbookService } from "../../../src/backend/runs/workbooks.js";
import { WorkbookReferenceWriteSchema } from "../../../src/models/processing/workbooks/read-result.js";
import { OnboardingCanonicalValueSchema } from "../../../src/models/workflows/onboarding/input.js";
import { ONBOARDING_ROSTER_GATE_ID } from "../../../src/models/workflows/onboarding/roster.js";
import { OnboardingResultSchema } from "../../../src/models/workflows/onboarding/result.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { testRunService, testWorkerPorts } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const descriptor = compileWorkflow(onboardingWorkflow).descriptor;
const runWorld = createOnboardingRunWorld();
const { fixture, executionFixture } = runWorld;
afterAll(runWorld.close);
afterEach(runWorld.cleanup);

it("keeps the gate open after a blank first-sheet legal name and completes with the second worksheet", async () => {
  const f = await executionFixture(false, { match: "unique", second: "blank-first-worksheet" });
  const root = f.start(), signal = new AbortController().signal, runId = root.envelope.runId;
  const authority = f.database.authority;
  assert.equal((await f.execution.step(root, signal)).outcome.state, "parked-gate");
  const parked = authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === ONBOARDING_ROSTER_GATE_ID);
  const resolution = f.section(parked).referenceChoices?.[0]?.resolution;
  assert.ok(resolution?.state === "available");
  assert.deepEqual(resolution.candidates.map(candidate => candidate.sheetId), ["people", "archive"]);
  const refused = f.kernel.execute(f.choice(parked, 0));
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
  assert.match(refused.message, /roster name values are invalid/u);
  const stillParked = authority.runs.get(runId);
  assert.deepEqual(stillParked?.lifecycle, parked.lifecycle);
  assert.equal(stillParked?.version, parked.version);
  assert.equal(authority.gateResults.get(`${runId}:${ONBOARDING_ROSTER_GATE_ID}`), undefined);
  assert.equal(f.kernel.execute(f.choice(parked, 1)).state, "applied");

  const { run } = await f.execution.execute(root, signal);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run?.lifecycle));
  assert.equal(run.envelope.runId, runId);
  const stored = authority.runResults.get(runId); assert.ok(stored);
  const output = OnboardingResultSchema.parse(stored.result.value);
  assert.equal(output.state, "filed");
  assert.equal(output.plan.employee.firstName, "Fixture");
  assert.equal(output.plan.employee.lastName, "Hire");
  assert.deepEqual(f.library.read(f.id).workbook.sheets.map(sheet => sheet.rows[1].cells[4].value), [null, "T009000001"]);
});

it("chooses one of two complete sources with the same row identity and never repeats that choice as a write", async () => {
  const f = await fixture("unique", { second: "conflicting" });
  assert.equal(f.repository.lastUsed("onboarding"), undefined);
  const started = f.start();
  assert.deepEqual(f.repository.lastUsed("onboarding")?.sources, [
    { libraryId: f.id, sheetId: "people" }, { libraryId: f.secondId, sheetId: "people" },
  ]);
  const roster = OnboardingCanonicalValueSchema.parse(started.input.parsed.value).roster;
  assert.equal(roster.state, "resolve-required");
  const parked = f.park(started);
  const available = f.section(parked).referenceChoices?.[0]?.resolution;
  assert.equal(available?.state, "available");
  if (available?.state !== "available") throw new Error("expected a source choice");
  assert.equal(available.candidates.length, 2);
  assert.deepEqual(available.candidates.map(candidate => [candidate.sheetId, candidate.rowId]), [["people", "people-person"], ["people", "people-person"]]);
  assert.equal(new Set(available.candidates.map(candidate => candidate.referenceDigest)).size, 2);
  assert.deepEqual(f.repository.runOperations(parked.envelope.runId), []);
  const choice = f.choice(parked, 1);
  const chosen = f.kernel.execute(choice);
  assert.equal(chosen.state, "applied", JSON.stringify(chosen));
  assert.equal(f.kernel.execute(choice).state, "already-applied");
  assert.deepEqual(f.repository.runOperations(parked.envelope.runId), []);
  const queued = f.database.authority.runs.get(parked.envelope.runId); assert.ok(queued?.lifecycle.state === "queued");
  const ports = testWorkerPorts(f.database, f.clock, { path: f.profilePath, descriptor, poolIndex: 1 });
  const worker = f.database.authority.workerSlots.list(descriptor.id).find(slot => slot.poolIndex === 1); assert.ok(worker);
  const claimed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: worker.workerId });
  assert.equal(claimed.state, "applied"); if (claimed.state !== "applied") throw new Error("claim refused");
  const lifecycle = testRunService(f.database, f.clock), claim = { workerId: worker.workerId,
    claimGeneration: claimed.run.claimGeneration }, now = f.clock.now().toISOString();
  for (const state of ["validating", "running"] as const) {
    assert.equal(lifecycle.workerTransition({ commandId: randomUUID(), runId: queued.envelope.runId, claim,
      lifecycle: { state, workerId: worker.workerId, claimedAt: now, heartbeatAt: now } }).state, "applied");
  }
  const running = f.database.authority.runs.get(queued.envelope.runId); assert.ok(running?.lifecycle.state === "running");
  const gate = f.database.authority.gateResults.get(`${running.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`); assert.ok(gate);
  const binding = authenticateOnboardingRosterChoice(f.database.authority, running, gate).row.binding;
  assert.equal(binding.workbookId, f.secondId);
  assert.equal(binding.sheetId, "people"); assert.equal(binding.rowId, "people-person");
  const workbooks = createRunWorkbookService({ database: f.database, clock: f.clock,
    resolveDescriptor: id => id === descriptor.id ? descriptor : undefined });
  const command = WorkbookReferenceWriteSchema.parse({ kind: "patch-reference", writeId: "result", typeId: "onboarding-roster",
    referenceDigest: binding.referenceDigest, key: f.key, values: [{ fieldId: "eid", value: "10800000" }] });
  assert.equal(workbooks.write(running, command).state, "applied");
  assert.equal(workbooks.write(running, command).state, "applied");
  assert.equal(f.repository.runOperations(running.envelope.runId).length, 1);
  const secondRows = f.library.read(f.secondId ?? "").workbook.sheets[0].rows;
  const firstRows = f.library.read(f.id).workbook.sheets[0].rows;
  assert.equal(secondRows[1].cells[3].value, "10800000");
  assert.equal(firstRows[1].cells[3].value, null);
  const latest = f.database.authority.runs.get(running.envelope.runId); assert.ok(latest);
  assert.equal(lifecycle.requeue({ commandId: randomUUID(), runId: latest.envelope.runId,
    expectedVersion: latest.version, claim, cause: "recovery" }).state, "applied");
});
it("resolves a person found in one of several sources and keeps a dry run from writing", async () => {
  const unique = await fixture("unique", { second: "other" });
  const resolved = OnboardingCanonicalValueSchema.parse(unique.start().input.parsed.value).roster;
  assert.equal(resolved.state, "resolved");
  if (resolved.state !== "resolved") throw new Error("expected one source match");
  assert.equal(resolved.row.binding.workbookId, unique.id);
  const missing = await fixture("missing", { second: "same" });
  const absent = OnboardingCanonicalValueSchema.parse(missing.start().input.parsed.value).roster;
  assert.equal(absent.state, "resolve-required");
  if (absent.state !== "resolve-required") throw new Error("expected a missing person");
  assert.equal(absent.reason, "row-missing");
  const dry = await fixture("unique", { second: "conflicting", dryRun: true });
  const parked = dry.park(dry.start());
  assert.equal(dry.kernel.execute(dry.choice(parked, 0)).state, "applied");
  const queued = dry.database.authority.runs.get(parked.envelope.runId); assert.ok(queued);
  const ports = testWorkerPorts(dry.database, dry.clock, { path: dry.profilePath, descriptor, poolIndex: 1 });
  const worker = dry.database.authority.workerSlots.list(descriptor.id).find(slot => slot.poolIndex === 1); assert.ok(worker);
  const claimed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: worker.workerId });
  assert.equal(claimed.state, "applied"); if (claimed.state !== "applied") throw new Error("claim refused");
  const lifecycle = testRunService(dry.database, dry.clock), claim = { workerId: worker.workerId, claimGeneration: claimed.run.claimGeneration };
  const now = dry.clock.now().toISOString();
  for (const state of ["validating", "running"] as const) {
    assert.equal(lifecycle.workerTransition({ commandId: randomUUID(), runId: queued.envelope.runId, claim,
      lifecycle: { state, workerId: worker.workerId, claimedAt: now, heartbeatAt: now } }).state, "applied");
  }
  const running = dry.database.authority.runs.get(queued.envelope.runId); assert.ok(running?.envelope.dryRun === true);
  const gate = dry.database.authority.gateResults.get(`${running.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`); assert.ok(gate);
  const binding = authenticateOnboardingRosterChoice(dry.database.authority, running, gate).row.binding;
  const workbooks = createRunWorkbookService({ database: dry.database, clock: dry.clock,
    resolveDescriptor: id => id === descriptor.id ? descriptor : undefined });
  assert.throws(() => workbooks.write(running, WorkbookReferenceWriteSchema.parse({ kind: "patch-reference", writeId: "result",
    typeId: "onboarding-roster", referenceDigest: binding.referenceDigest, key: dry.key, values: [{ fieldId: "eid", value: "10800000" }] })),
    { code: "WORKBOOK_INVALID" });
  assert.deepEqual(dry.repository.runOperations(running.envelope.runId), []);
  assert.equal(dry.library.read(binding.workbookId).workbook.sheets[0].rows[1].cells[3].value, null);
  const latest = dry.database.authority.runs.get(running.envelope.runId); assert.ok(latest);
  assert.equal(lifecycle.requeue({ commandId: randomUUID(), runId: latest.envelope.runId,
    expectedVersion: latest.version, claim, cause: "recovery" }).state, "applied");
});
