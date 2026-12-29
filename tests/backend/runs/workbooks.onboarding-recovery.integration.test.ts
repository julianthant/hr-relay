import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import type { RunRecord } from "../../../src/models/run/record.js";
import { createRunTerminalEvidenceResult } from "../../../src/models/run/result.js";
import { RunLifecycleCommandAuditRecordSchema } from "../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../src/rules/commands/lifecycle-command-id.js";
import { authenticateOnboardingRosterChoice } from "../../../src/backend/runs/workbooks.js";
import { parseRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import { ONBOARDING_ROSTER_GATE_ID } from "../../../src/models/workflows/onboarding/roster.js";
import { readTimelineRecords } from "../../../src/backend/storage/events/timeline-reader.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

type Fixture = Awaited<ReturnType<typeof world.fixture>>;

function assertFreshCandidates(f: Fixture, fresh: RunRecord) {
  const available = f.section(fresh).referenceChoices?.[0];
  assert.ok(available?.resolution.state === "available");
  assert.deepEqual(available.resolution.candidates.map(candidate => candidate.label),
    ['"Synthetic.xlsx" · people · Row 2', '"Other roster.xlsx" · people · Row 2']);
  assert.deepEqual(available.resolution.candidates.map(candidate =>
    candidate.values?.find(value => value.fieldId === "fullName")?.value), ["Revised First Hire", "Revised Second Hire"]);
  const opened = f.database.authority.timelineEvents.get(available.native.eventId);
  assert.ok(opened?.source.kind === "native" && opened.scope.kind === "run" && opened.scope.runId === fresh.envelope.runId);
  assert.ok(opened.payload.kind === "span" && opened.payload.event.t === "gate.opened");
  assert.equal(opened.payload.event.gate, ONBOARDING_ROSTER_GATE_ID);
}

function assertResolvedChoice(f: Fixture, queued: RunRecord, selection: ReturnType<typeof authenticateOnboardingRosterChoice>["native"]) {
  const resolved = f.section(queued).referenceChoices?.[0];
  assert.ok(resolved?.resolution.state === "resolved");
  assert.deepEqual(resolved.native, selection);
  const native = f.database.authority.timelineEvents.get(selection.eventId);
  assert.ok(native?.payload.kind === "span" && native.payload.event.t === "gate.resolved");
  assert.equal(native.payload.event.runId, queued.envelope.runId);
}

function assertCancellation(f: Fixture, cancelled: RunRecord, operatorCommandId: string) {
  const { lifecycleJournal, runResults } = f.database.authority;
  const runId = cancelled.envelope.runId;
  const commandId = lifecycleCommandId("operator-cancel", { commandId: operatorCommandId, runId });
  const audit = RunLifecycleCommandAuditRecordSchema.parse(lifecycleJournal.findAuditByCommand(commandId));
  assert.deepEqual(lifecycleJournal.getCommand(commandId), audit.request);
  assert.equal(audit.request.commandId, commandId);
  assert.ok(audit.result.kind === "run");
  assert.equal(audit.result.runId, runId);
  assert.equal(audit.result.appliedVersion, cancelled.version);
  const expected = createRunTerminalEvidenceResult(cancelled, {
    kind: "lifecycle-evidence", outcome: "cancelled", commandId, auditId: audit.auditId,
    requestFingerprint: audit.request.requestFingerprint, appliedVersion: cancelled.version,
  });
  assert.deepEqual(runResults.get(runId), expected);
  return expected;
}

it("recovers a stale pre-write Onboarding choice only through Cancel and a new single-person Start", async () => {
  const f = await world.fixture("unique", { second: "conflicting" });
  assert.ok(f.secondId);
  const support = f.checkSheet("Supporting roster", "Hires", ["email", "fullName"], [[f.key, "Fixture Hire"]]);
  const request = f.withChecks([support]);
  const old = f.park(f.start(request));
  const oldInput = structuredClone(old.input);
  const stale = f.choice(old, 1);
  assert.ok(stale.type === "resolve-workbook-reference-row");
  const authority = f.database.authority;
  const events = (runId: string) => readTimelineRecords(authority.timelineEvents, 0, runId).records;
  const oldEvents = events(old.envelope.runId);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised First Hire"; });
  const refusal = f.kernel.execute(stale);
  assert.ok(refusal.state === "rejected" && refusal.code === "invalid-state");
  const audit = authority.commandAudits.findByCommand(stale.commandId);
  assert.ok(audit);
  assert.deepEqual(audit.request, stale);
  assert.deepEqual(audit.result, refusal);
  assert.deepEqual(authority.commands.get(stale.commandId), stale);
  assert.deepEqual(f.kernel.execute(stale), refusal);
  assert.deepEqual(authority.commandAudits.findByCommand(stale.commandId), audit);
  assert.deepEqual(events(old.envelope.runId), oldEvents);
  assert.deepEqual(authority.runs.get(old.envelope.runId), old);
  assert.deepEqual(f.section(old).referenceChoices?.[0]?.resolution,
    { state: "unavailable", code: "WORKBOOK_ROSTER_CHANGED", candidates: [] });

  const latest = () => ({ ...request, workbookReferences: request.workbookReferences.map(reference => ({
    ...reference, expectedVersion: f.library.read(reference.libraryId).version,
  })) });
  const blocked = f.plan(latest());
  assert.deepEqual(blocked.planned, []);
  assert.deepEqual(blocked.refused.map(row => [row.entry, row.code]), [[1, "active-run-exists"]]);
  const retry = f.kernel.execute({ commandId: world.nextCommandId(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "retry",
    target: { runId: old.envelope.runId, expectedVersion: old.version } });
  assert.ok(retry.state === "rejected" && retry.code === "invalid-state");

  const other = f.park(f.start({ ...latest(), submissions: [{ ...request.submissions[0], email: "other@example.test" }] }));
  const otherEvents = events(other.envelope.runId);
  const second = f.library.read(f.secondId);
  const revised = structuredClone(second.workbook);
  revised.sheets[0].rows[1].cells[1].value = "Revised Second Hire";
  f.library.save(f.secondId, second.version, revised);
  const saved = request.workbookReferences.map(reference => f.library.read(reference.libraryId));
  const cancel = { commandId: world.nextCommandId(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "cancel",
    target: { runId: old.envelope.runId, expectedVersion: old.version } };
  assert.equal(f.kernel.execute(cancel).state, "applied");
  const cancelled = authority.runs.get(old.envelope.runId);
  assert.ok(cancelled);
  assert.equal(cancelled.lifecycle.state, "terminal");
  assert.equal(cancelled.lifecycle.outcome, "cancelled");
  assert.equal(cancelled.version, old.version + 1);
  const cancellation = assertCancellation(f, cancelled, cancel.commandId);
  assert.deepEqual(cancelled.input, oldInput);
  assert.deepEqual(f.kernel.execute(stale), refusal);
  assert.deepEqual(authority.commandAudits.findByCommand(stale.commandId), audit);
  assert.deepEqual(f.section(cancelled).referenceChoices?.[0]?.resolution,
    { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
  const cancelledEvents = events(old.envelope.runId);

  const fresh = f.park(f.start(latest()));
  assert.notEqual(fresh.envelope.runId, old.envelope.runId);
  assert.equal(fresh.envelope.itemId, old.envelope.itemId);
  assert.equal(fresh.envelope.parent, undefined);
  assert.ok(fresh.input.workbookReferences);
  assert.ok(oldInput.workbookReferences);
  const references = fresh.input.workbookReferences.map(parseRunWorkbookReference);
  assert.deepEqual(references.map(reference => [reference.snapshot.libraryId, reference.snapshot.version]),
    saved.map(record => [record.libraryId, record.version]));
  const supporting = references.find(reference => reference.snapshot.libraryId === support.libraryId);
  assert.ok(supporting);
  assert.equal(supporting.request.typeId, support.typeId);
  assert.deepEqual(supporting.snapshot.worksheets.map(sheet => [sheet.sheetId, sheet.name]), [["sheet", "Hires"]]);
  assert.deepEqual(fresh.input.workbookReferences.at(-1), oldInput.workbookReferences.at(-1));
  assertFreshCandidates(f, fresh);
  const command = f.choice(fresh, 1);
  assert.ok(command.type === "resolve-workbook-reference-row");
  assert.notEqual(command.payload.referenceDigest, stale.payload.referenceDigest);
  assert.notEqual(command.target.referenceDigest, stale.target.referenceDigest);
  for (const invalid of [
    { ...command, payload: stale.payload },
    { ...command, target: { ...command.target, referenceDigest: stale.target.referenceDigest } },
    { ...stale, target: { ...stale.target, expectedVersion: cancelled.version } },
    { ...command, target: { ...command.target, key: "other@example.test" } },
  ]) {
    const result = f.kernel.execute({ ...invalid, commandId: world.nextCommandId() });
    assert.ok(result.state === "rejected" && result.code === "invalid-state");
  }
  assert.deepEqual(authority.gateResults.listByRun(fresh.envelope.runId), []);
  assert.deepEqual(authority.runs.get(fresh.envelope.runId), fresh);
  assert.deepEqual(f.kernel.execute(stale), refusal);
  assert.equal(f.kernel.execute(command).state, "applied");
  const queued = authority.runs.get(fresh.envelope.runId);
  assert.ok(queued);
  assert.equal(queued.lifecycle.state, "queued");
  assert.equal(queued.version, fresh.version + 1);
  assert.deepEqual(queued.input, fresh.input);
  const gates = authority.gateResults.listByRun(fresh.envelope.runId);
  assert.equal(gates.length, 1);
  const selected = authenticateOnboardingRosterChoice(authority, queued, gates[0], "recheck");
  assert.deepEqual(selected.row.binding, {
    workbookId: f.secondId, workbookType: "onboarding-roster", referenceDigest: command.payload.referenceDigest,
    workbookVersion: f.library.read(f.secondId).version, capturedAt: f.clock.now().toISOString(),
    rowKey: { email: f.key }, sheetId: "people", rowId: "people-person",
  });
  assert.equal(selected.row.references.legalName, "Revised Second Hire");
  assertResolvedChoice(f, queued, selected.native);
  const settled = events(fresh.envelope.runId);
  assert.equal(settled.filter(event => event.payload.kind === "span" && event.payload.event.t === "gate.resolved").length, 1);
  assert.equal(f.kernel.execute(command).state, "already-applied");
  const duplicate = f.kernel.execute({ ...command, commandId: world.nextCommandId() });
  assert.ok(duplicate.state === "rejected" && duplicate.code === "invalid-state");
  assert.deepEqual(events(fresh.envelope.runId), settled);
  assert.deepEqual(authority.gateResults.listByRun(fresh.envelope.runId), gates);
  assert.deepEqual(authority.runs.get(fresh.envelope.runId), queued);
  assert.deepEqual(authority.runs.get(old.envelope.runId), cancelled);
  assert.deepEqual(events(old.envelope.runId), cancelledEvents);
  assert.deepEqual(authority.commandAudits.findByCommand(stale.commandId), audit);
  assert.deepEqual(authority.runs.get(other.envelope.runId), other);
  assert.deepEqual(events(other.envelope.runId), otherEvents);
  assert.equal(authority.runs.listByWorkflow("onboarding").length, 3);
  assert.deepEqual(request.workbookReferences.map(reference => f.library.read(reference.libraryId)), saved);
  assert.deepEqual(authority.gateResults.listByRun(cancelled.envelope.runId), []);
  assert.deepEqual(authority.gateResults.listByRun(other.envelope.runId), []);
  assert.deepEqual(authority.runResults.get(cancelled.envelope.runId), cancellation);
  assert.equal(authority.runResults.get(queued.envelope.runId), undefined);
  assert.equal(authority.runResults.get(other.envelope.runId), undefined);
  for (const run of [cancelled, queued, other]) {
    assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
    assert.deepEqual(authority.writeIntents.listByRun(run.envelope.runId), []);
  }
});
