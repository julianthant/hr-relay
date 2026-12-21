import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createOcrSourceService } from "../../../../src/backend/runs/commands/ocr-source-service.js";
import { createStartPlanService, type StartPlanWire } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { StandaloneOcrCanonicalValue } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { READING_ID } from "../../../support/fixtures/ocr/source-pages.js";
import { STANDALONE_START_PDF, standaloneRosterWorkbook } from "../../../support/fixtures/ocr/standalone-start.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

async function plannerFixture() {
  const { descriptor } = workflowModuleOf("standalone-ocr");
  const harness = await world.executorHarness({ descriptor });
  const { database, clock, path, profile: { admission } } = harness.authority;
  const { authority } = database;
  const active = authority.runtimeConfig.get();
  assert.ok(active);
  const resolve = (id: string) => id === descriptor.id ? descriptor : undefined;
  const workbooks = createWorkbookLibraryService({ repository: authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const ocrProviderAvailable = () => true;
  const canonical = canonicalChildExecution(harness.deps, database, path, { resolve, options: { workbooks, ocrProviderAvailable } });
  const service = createStartPlanService({
    authority: database, authorityRead: database, descriptors: { resolve }, workbooks, ocrProviderAvailable,
    clock, ids: { uuid: randomUUID }, planTtlMs: 600_000, plannedBy: LOCAL_OPERATOR_ACTOR_ID,
    configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId,
  });
  const artifacts = createContentAddressedArtifactWriter({ admission });
  const artifactReader = createServerVerifiedArtifactReader({ admission });
  await Promise.all([artifacts.ready, artifactReader.ready]);
  const sources = createOcrSourceService({
    database, reader: canonical.lifecycle, clock, artifacts, artifactReader,
    assertCurrent: () => admission.assertProfileRuntime(),
  });
  const upload = await sources.upload({ actorId: LOCAL_OPERATOR_ACTOR_ID, fileName: "sample.pdf",
    mediaType: "application/pdf", bytes: new TextEncoder().encode(STANDALONE_START_PDF) });
  const input = { document: upload.artifact, fileName: upload.fileName, readingId: READING_ID,
    formType: "oath", reading: { kind: "subscription" } };
  const plan = (rosterMode?: "saved" | "none", workbookReferences?: readonly unknown[]) => service.plan({
    workflowId: descriptor.id, submissions: [{ ...input, ...(rosterMode === undefined ? {} : { rosterMode }) }],
    dryRun: false, selectedStepKeys: descriptor.timeline.map(step => step.key),
    ...(workbookReferences === undefined ? {} : { workbookReferences }),
  });
  const confirm = (reviewed: StartPlanWire) => canonical.kernel.execute({
    commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(),
    target: { workflowId: reviewed.workflowId, startPlanId: reviewed.startPlanId, expectedVersion: reviewed.expectedVersion },
    payload: reviewed.fingerprints,
  });
  return { authority, descriptor, plan, confirm, workbooks, upload };
}

function assertRefused(reviewed: StartPlanWire, code: StartPlanWire["refused"][number]["code"], message?: string) {
  assert.deepEqual(reviewed.planned, []);
  assert.equal(reviewed.refused.length, 1);
  assert.equal(reviewed.refused[0]?.code, code);
  if (message !== undefined) assert.equal(reviewed.refused[0]?.message, message);
}

it("plans and confirms explicit no roster against an empty library", async () => {
  const { authority, descriptor, plan, confirm, upload } = await plannerFixture();
  assert.deepEqual(authority.workbooks.catalog(), []);
  const reviewed = plan("none");
  assert.deepEqual(reviewed.refused, []);
  assert.equal(reviewed.planned.length, 1);
  assert.deepEqual(reviewed.planned[0]?.workbookReferences ?? [], []);
  const result = confirm(reviewed);
  assert.equal(result.state, "applied");
  const run = authority.runs.get(singleAppliedRunId(result));
  assert.ok(run);
  assert.equal(run.envelope.workflow, descriptor.id);
  const { document, rosterMode, roster, rosterChoice } = StandaloneOcrCanonicalValue.parse(run.input.parsed.value);
  assert.deepEqual(document, upload.artifact);
  assert.equal(rosterMode, "none");
  assert.equal(roster, null);
  assert.equal(rosterChoice, "not-required");
  assert.deepEqual(run.input.workbookReferences ?? [], []);
  assert.deepEqual(authority.workbooks.catalog(), []);
  assert.equal(authority.workbooks.lastUsed(descriptor.id), undefined);
});

it("refuses an omitted roster mode, an absent saved selection and a named source missing from the library", async () => {
  const { authority, descriptor, plan } = await plannerFixture();
  const missing = [{ entry: 1, libraryId: "missing-roster", sheetId: "people", expectedVersion: 1 }];
  assert.deepEqual(authority.workbooks.catalog(), []);
  assertRefused(plan(), "input-invalid");
  assertRefused(plan("saved"), "capability-unavailable", ERROR_CATALOG.WORKBOOK_REFERENCE_MISSING.text);
  assertRefused(plan("saved", missing), "capability-unavailable", ERROR_CATALOG.WORKBOOK_NOT_FOUND.text);
  assertRefused(plan("none", missing), "capability-unavailable", ERROR_CATALOG.WORKBOOK_INVALID.text);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
});

it("requires the saved roster revision at planning and confirmation", async () => {
  const { authority, descriptor, plan, confirm, workbooks } = await plannerFixture();
  workbooks.putType({ id: "ocr-roster", name: "OCR roster", keyFieldId: "eid", fields: ["eid", "fullName"], defaultWorkbookId: null });
  const roster = workbooks.create(standaloneRosterWorkbook());
  workbooks.operatorOperation(roster.libraryId, "set-ocr-roster-type", { kind: "metadata", expectedVersion: roster.version,
    metadata: { typeId: "ocr-roster", sharePoint: null } });
  const original = workbooks.read(roster.libraryId);
  const selected = { entry: 1, libraryId: roster.libraryId, sheetId: "people", expectedVersion: original.version };
  const reviewed = plan("saved", [selected]);
  assert.deepEqual(reviewed.refused, []);
  assert.equal(reviewed.planned.length, 1);
  assert.equal(reviewed.planned[0]?.workbookReferences?.[0]?.version, original.version);

  const edited = structuredClone(original.workbook);
  edited.sheets[0].rows[1].cells[1].value = "Example, Robin";
  const current = workbooks.save(roster.libraryId, original.version, edited);
  assertRefused(plan("saved", [selected]), "capability-unavailable", ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text);
  const refused = confirm(reviewed);
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
  assert.equal(authority.workbooks.lastUsed(descriptor.id), undefined);

  const fresh = plan("saved", [{ ...selected, expectedVersion: current.version }]);
  assert.deepEqual(fresh.refused, []);
  assert.equal(fresh.planned[0]?.workbookReferences?.[0]?.version, current.version);
  const accepted = confirm(fresh);
  assert.equal(accepted.state, "applied");
  const run = authority.runs.get(singleAppliedRunId(accepted));
  assert.ok(run);
  const input = StandaloneOcrCanonicalValue.parse(run.input.parsed.value);
  assert.equal(input.rosterMode, "saved");
  assert.ok(input.roster);
  assert.deepEqual(authority.workbooks.lastUsed(descriptor.id)?.sources, [{ libraryId: roster.libraryId, sheetId: "people" }]);
});
