import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { referenceCheckpoint } from "../../../src/backend/runs/workbook-reference-checkpoint.js";
import { ReadWorkbookReference } from "../../../src/models/processing/workbooks/read-reference.js";
import { PositiveIntSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { buildRunWorkbookSection } from "../../../src/backend/runs/workbooks.js";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { authenticateRecheckGate } from "../../../src/backend/runtime/execution/recheck-evidence.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { deriveGateResultCheckpointFingerprint, OperatorGateResultRecordSchema } from "../../../src/models/workflow/gates.js";
import { WorksheetRowChoiceSchema, WORKSHEET_ROW_CHOICE_GATE } from "../../../src/models/processing/workbooks/reference-choice.js";
import { I9CheckStartResultSchema } from "../../../src/models/workflows/i9-check/batch.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { createI9CheckStartWorld } from "../../support/helpers/backend/i9-check-start-world.js";
import { assertMismatchedRunRefusesRowChoices } from "../../support/helpers/backend/mismatched-row-choice.js";
import { replaceOcrAuditRead, replaceOcrCommandRead } from "../../support/helpers/backend/ocr-proof-reads.js";
import { assertContinuedWorksheetReceipt, rerunAfterWorksheetChoice } from "../../support/helpers/backend/worksheet-choice-continuation.js";

const world = createI9CheckStartWorld();
afterEach(world.cleanup);

async function parkBatch(signal: AbortSignal) {
  const f = await world.fixture({ multiSheet: "conflicting", singlePdf: true });
  await f.canonical.execute(f.run, signal);
  f.approveNext();
  const { run: parked } = await f.canonical.execute(f.run, signal);
  assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === WORKSHEET_ROW_CHOICE_GATE);
  return { ...f, parked };
}

function withoutResolutionEvent(repositories: AuthorityRepositories, commandId: string): AuthorityRepositories {
  const eventId = lifecycleCommandId("timeline-gate-resolved", commandId);
  assert.ok(repositories.timelineEvents.get(eventId));
  return { ...repositories, timelineEvents: { ...repositories.timelineEvents,
    get: id => id === eventId ? undefined : repositories.timelineEvents.get(id) } };
}

it("settles a continued worksheet choice and refuses its receipt if the source command, audit or native event is missing", async () => {
  const signal = new AbortController().signal;
  const f = await parkBatch(signal);
  const { database, canonical, parked, root } = f;
  const reference = { nodeId: "read-reference", contract: ReadWorkbookReference };
  assert.equal(referenceCheckpoint(database.authority, parked, false, reference)?.runId, parked.envelope.runId);
  const { continuation: _continuation, ...envelope } = parked.envelope;
  const freshAttempt = { ...parked, envelope: { ...envelope, runId: RunIdSchema.parse(randomUUID()),
    attempt: PositiveIntSchema.parse(parked.envelope.attempt + 1) } };
  assert.equal(referenceCheckpoint(database.authority, freshAttempt, false, reference), undefined);
  const choice = buildRunWorkbookSection(database.authority, parked).referenceChoices?.[0]?.resolution;
  assert.ok(choice?.state === "available");
  const row = choice.candidates.find(candidate => candidate.sheetId === "archive");
  assert.ok(row?.referenceDigest !== undefined && row.workbookVersion !== undefined);
  const commandId = randomUUID();
  const outcome = canonical.kernel.execute({ commandId, family: "run", type: "resolve-workbook-reference-row",
    source: "run-detail", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: choice.target,
    payload: { sheetId: row.sheetId, rowId: row.rowId, referenceDigest: row.referenceDigest, workbookVersion: row.workbookVersion } });
  assert.equal(outcome.state, "applied");
  assert.equal(database.authority.runs.get(parked.envelope.runId)?.lifecycle.state, "queued");

  const gate = database.authority.gateResults.get(`${parked.envelope.runId}:${WORKSHEET_ROW_CHOICE_GATE}`);
  const node = descriptorRuntimeNodes(root.descriptor).find(item => item.id === WORKSHEET_ROW_CHOICE_GATE);
  assert.ok(gate && "commandId" in gate && node?.kind === "gate");
  const check = (candidate: typeof gate) => authenticateRecheckGate({ initial: parked, deps: { authority: database } }, node, candidate,
    { fencedAt: Date.parse(gate.resolvedAt), scope: { input: parked.input.parsed.value, outputs: {} } });
  check(gate);
  const audit = database.authority.commandAudits.findByCommand(commandId);
  assert.ok(audit);
  const originalTransaction = database.withAuthorityTransaction.bind(database);
  database.withAuthorityTransaction = work => originalTransaction(repositories =>
    work(replaceOcrAuditRead(repositories, commandId, { ...audit, versionChanges: [] })));
  try {
    assert.throws(() => check(gate), /recheck-gate-approval-unproved/u);
  } finally {
    database.withAuthorityTransaction = originalTransaction;
  }
  const value = WorksheetRowChoiceSchema.parse(gate.result.value);
  const altered = { ...gate.result, value: WorksheetRowChoiceSchema.parse({ ...value, rows: value.rows.map(item => ({ ...item, sheetId: "history" })) }) };
  assert.throws(() => check({ ...gate, result: altered, checkpointFingerprint: deriveGateResultCheckpointFingerprint(altered) }), /recheck-gate-approval-unproved/u);

  const continued = rerunAfterWorksheetChoice(f, root.descriptor, parked);
  const runId = continued.rerun.envelope.runId;
  const settled = await canonical.execute(continued.rerun, signal);
  assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "done");
  const result = database.authority.runResults.get(runId);
  assert.ok(result);
  const output = I9CheckStartResultSchema.parse(result.result.value);
  assert.deepEqual(output.tracker.rows.map(person => person.ppsEid), ["000067890", "000012345"]);
  assertContinuedWorksheetReceipt(f, root.descriptor, continued);

  const receipts = createReceiptService({ database, runReader: canonical.lifecycle, descriptors: [root.descriptor] });
  const receipt = receipts.ensureReceipt(runId);
  const transaction = database.withAuthorityTransaction.bind(database);
  for (const [label, damage] of [
    ["command", replaceOcrCommandRead], ["audit", replaceOcrAuditRead], ["native event", withoutResolutionEvent],
  ] as const) {
    database.withAuthorityTransaction = work => transaction(repositories => work(damage(repositories, commandId, undefined)));
    try {
      assert.throws(() => receipts.ensureReceipt(runId), { code: "WORKBOOK_STORAGE_CORRUPT" }, label);
    } finally {
      database.withAuthorityTransaction = transaction;
    }
  }
  assert.deepEqual(receipts.ensureReceipt(runId), receipt);
});

it("refuses an applied intermediate row choice even after a lost reply and final selection", async () => {
  const signal = new AbortController().signal;
  const f = await world.fixture({ multiSheet: "two-conflicts", singlePdf: true });
  const { canonical, database, run, root } = f;
  await canonical.execute(run, signal);
  f.approveNext();
  const { run: parked } = await canonical.execute(run, signal);
  assert.ok(parked?.lifecycle.state === "parked-gate");
  const choices = buildRunWorkbookSection(database.authority, parked).referenceChoices;
  assert.equal(choices?.length, 2);
  const select = (index: number) => {
    const choice = choices?.[index]?.resolution;
    assert.ok(choice?.state === "available");
    const row = choice.candidates.find(item => item.sheetId === "archive");
    assert.ok(row);
    const request = { commandId: randomUUID(), family: "run", type: "resolve-workbook-reference-row",
      source: "run-detail", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: choice.target,
      payload: { sheetId: row.sheetId, rowId: row.rowId, referenceDigest: row.referenceDigest, workbookVersion: row.workbookVersion } };
    assert.equal(canonical.kernel.execute(request).state, "applied");
    assert.equal(canonical.kernel.execute(request).state, "already-applied");
    return request;
  };
  const first = select(0);
  const key = `${parked.envelope.runId}:${WORKSHEET_ROW_CHOICE_GATE}`;
  assert.equal(database.authority.gateResults.get(key), undefined);
  assert.equal(database.authority.runs.get(parked.envelope.runId)?.lifecycle.state, "parked-gate");
  select(1);
  const gate = database.authority.gateResults.get(key);
  const node = descriptorRuntimeNodes(root.descriptor).find(item => item.id === WORKSHEET_ROW_CHOICE_GATE);
  assert.ok(gate && "commandId" in gate && node?.kind === "gate");
  const pending = OperatorGateResultRecordSchema.parse({ ...gate, commandId: first.commandId });
  const context = { initial: parked, deps: { authority: database } };
  const evidence = { fencedAt: Date.parse(gate.resolvedAt), scope: { input: parked.input.parsed.value, outputs: {} } };
  authenticateRecheckGate(context, node, gate, evidence);
  assert.throws(() => authenticateRecheckGate(context, node, pending, evidence), /recheck-gate-approval-unproved/u);
});

it("offers and records no row when an I-9 run no longer matches its registered workflow", async () => {
  const signal = new AbortController().signal;
  const f = await world.fixture({ multiSheet: "two-conflicts", singlePdf: true });
  await f.canonical.execute(f.run, signal);
  f.approveNext();
  const { run: parked } = await f.canonical.execute(f.run, signal);
  assert.ok(parked);
  assertMismatchedRunRefusesRowChoices({ database: f.database, kernel: f.canonical.kernel, clock: f.clock }, f.root.descriptor, parked);
});
