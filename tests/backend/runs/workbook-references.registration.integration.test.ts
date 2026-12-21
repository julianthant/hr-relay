import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { requireLifecycleApplied } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { buildRunWorkbookSection } from "../../../src/backend/runs/workbooks.js";
import { authenticateRecheckGate } from "../../../src/backend/runtime/execution/recheck-evidence.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../../../src/models/processing/workbooks/reference-choice.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import type { GateDecisionDeclarationSchema } from "../../../src/models/trust/gate-decisions.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint } from "../../../src/models/workflow/gates.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { OcrCanonicalInput, OcrInputSchema } from "../../../src/models/workflows/ocr/input.js";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { createWorkflowDescriptorRegistry } from "../../../src/workflows/registry.js";
import { workbookRowReviewFixture } from "../../support/fixtures/backend/workbook-row-review.js";
import { HASH_A, NOW } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { testWorkerPorts } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { createCommandKernelTestWorld, type Harness } from "../../support/helpers/backend/command-kernel-harness.js";

const { workflowId } = vi.hoisted(() => ({ workflowId: "synthetic-row-review" }));

vi.mock("../../../src/models/trust/gate-decision-entries.js", async (importOriginal) => {
  const { gateDecisionEntries } = await importOriginal<typeof import("../../../src/models/trust/gate-decision-entries.js")>();
  const registration = {
    workflowId,
    gateId: "worksheet-row-choice",
    rowSelection: "ocr-roster",
    decisionPath: "decision",
    boundEvidencePath: "referenceDigest",
    resolution: { source: "workbook-reference", boundInputPath: "roster.referenceDigest",
      inputCondition: { path: "rosterChoice", equals: "required" } },
    arms: [{ value: "selected", outcome: "taken", summary: "An operator selected a retained roster row.", label: "Use the row" }],
  } satisfies z.input<typeof GateDecisionDeclarationSchema>;
  return { gateDecisionEntries: [...gateDecisionEntries, registration] };
});

const descriptor = defineWorkflowDescriptor({
  id: workflowId,
  version: 1,
  contractFingerprint: HASH_A,
  code: "srr",
  label: "Synthetic row review",
  icon: "FileScan",
  category: "documents",
  canonicalInput: OcrCanonicalInput,
  inputSubject: "document",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: input => input.document.sha256 },
  presentation: { title: () => "Synthetic row review" },
  scenarios: ["synthetic-row-review/conflicting-roster"],
  flow: flow(OcrInputSchema)
    .gate(WORKSHEET_ROW_CHOICE_GATE, {
      dependsOn: [],
      label: "Choose roster rows",
      resolvedBy: "operator",
      result: WorksheetRowChoiceSchema,
      when: { kind: "equals", of: { from: "input", path: "rosterChoice" }, value: "required" },
    })
    .build({
      schema: z.strictObject({ choice: WorksheetRowChoiceSchema.nullable() }),
      dependsOn: [WORKSHEET_ROW_CHOICE_GATE],
      derive: ({ input, outputs }) => ({
        choice: input.rosterChoice === "required"
          ? WorksheetRowChoiceSchema.parse(outputs[WORKSHEET_ROW_CHOICE_GATE]) : null,
      }),
    }),
});

const { openDatabases, profiles, createHarness, nextCommandId } = createCommandKernelTestWorld();

afterEach(async () => {
  for (const database of openDatabases.splice(0)) database.close();
  for (const profile of profiles.splice(0)) await profile.close();
});

function parkFixture({ database, stateRoot, clock }: Harness) {
  const { run, book } = workbookRowReviewFixture(1);
  const { authority } = database;
  const active = authority.runtimeConfig.get();
  assert.ok(active);
  authority.workbooks.create(book);
  const envelope = { ...run.envelope, workflow: descriptor.id, descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint, configFingerprint: active.configFingerprint,
    configSnapshotId: active.configSnapshotId, dryRun: true };
  const queued = RunRecordSchema.parse({ ...run, envelope, lifecycle: { state: "queued" }, input: { ...run.input,
    raw: run.input.parsed.value, ingressSchemaHash: deriveSchemaHash(OcrInputSchema, "input") } });
  assert.equal(authority.runs.enqueue(queued).state, "inserted");
  const worker = testWorkerPorts(database, clock, { path: join(stateRoot, "state.db"), descriptor, poolIndex: 1 });
  const slot = authority.workerSlots.active(descriptor.id)[0];
  assert.ok(slot);
  const claimed = requireLifecycleApplied(worker.claimNext({ commandId: nextCommandId(), workflow: descriptor.id, workerId: slot.workerId }));
  const claim = { workerId: slot.workerId, claimGeneration: claimed.claimGeneration };
  const workerTimes = { workerId: slot.workerId, claimedAt: NOW, heartbeatAt: NOW };
  let current = claimed;
  for (const state of ["validating", "running"] as const) {
    current = requireLifecycleApplied(worker.lifecycle.workerTransition({
      commandId: nextCommandId(), runId: envelope.runId, expectedVersion: current.version, claim,
      lifecycle: { state, ...workerTimes },
    }));
  }
  return requireLifecycleApplied(worker.lifecycle.workerTransition({
    commandId: nextCommandId(), runId: envelope.runId, expectedVersion: current.version, claim, lifecycle: run.lifecycle,
  }));
}

it("settles and authenticates a worksheet choice from a newly registered workflow", async () => {
  const registry = createWorkflowDescriptorRegistry([descriptor], []);
  const descriptors = [...registry.descriptors];
  const harness = await createHarness(undefined, { descriptors });
  const { database, kernel } = harness;
  const { authority } = database;
  const parked = parkFixture(harness);
  const runId = parked.envelope.runId;
  const choice = buildRunWorkbookSection(authority, parked).referenceChoices?.[0]?.resolution;
  assert.ok(choice?.state === "available");
  const selected = choice.candidates.find(candidate => candidate.rowId === "1");
  assert.ok(selected);
  const command = {
    commandId: nextCommandId(),
    family: "run", type: "resolve-workbook-reference-row", source: "run-detail",
    requestedBy: "local-operator", requestedAt: NOW, target: choice.target,
    payload: { sheetId: selected.sheetId, rowId: selected.rowId },
  };
  descriptors.pop();
  const refused = kernel.execute({ ...command, commandId: nextCommandId() });
  assert.ok(refused.state === "rejected");
  assert.equal(refused.code, "target-not-found");
  assert.deepEqual(authority.runs.get(runId), parked);
  assert.deepEqual(authority.gateResults.listByRun(runId), []);
  descriptors.push(...registry.descriptors);

  const result = kernel.execute(command);
  assert.equal(result.state, "applied", JSON.stringify(result));
  const resumed = authority.runs.get(runId);
  assert.ok(resumed);
  assert.equal(resumed.lifecycle.state, "queued");
  assert.equal(resumed.version, parked.version + 1);
  assert.deepEqual(resumed.input.workbookReferences, parked.input.workbookReferences);

  const gate = authority.gateResults.get(`${runId}:${WORKSHEET_ROW_CHOICE_GATE}`);
  const node = descriptorRuntimeNodes(descriptor).find(item => item.id === WORKSHEET_ROW_CHOICE_GATE);
  assert.ok(gate && "commandId" in gate && node?.kind === "gate");
  assert.equal(gate.commandId, command.commandId);
  assert.deepEqual(gate.result, {
    schemaHash: deriveSchemaHash(WorksheetRowChoiceSchema, "output"),
    value: { decision: "selected", referenceDigest: choice.target.referenceDigest,
      rows: [{ key: choice.target.key, referenceDigest: choice.target.referenceDigest, sheetId: "people", rowId: "1" }] },
  });
  const context = { initial: resumed, deps: { authority: database } };
  const evidence = { fencedAt: Date.parse(NOW), scope: { input: resumed.input.parsed.value, outputs: {} } };
  authenticateRecheckGate(context, node, gate, evidence);

  const value = WorksheetRowChoiceSchema.parse(gate.result.value);
  const altered = { ...gate.result, value: { ...value, rows: value.rows.map(row => ({ ...row, rowId: "0" })) } };
  assert.throws(() => authenticateRecheckGate(context, node,
    { ...gate, result: altered, checkpointFingerprint: deriveGateResultCheckpointFingerprint(altered) }, evidence),
    /recheck-gate-approval-unproved/u);

  const cursor = authority.timelineEvents.highWaterMark();
  descriptors.pop();
  assert.equal(kernel.execute(command).state, "already-applied");
  assert.equal(authority.timelineEvents.highWaterMark(), cursor);
  assert.deepEqual(authority.runs.get(runId), resumed);
  assert.deepEqual(authority.gateResults.listByRun(runId), [gate]);
});
