import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { standaloneOcrStartPdfRefusal } from "../../../../src/backend/runs/start/standalone-ocr-rerun.js";
import { ProfileSessionRefusedError } from "../../../../src/backend/profiles/profile-errors.js";
import { createOcrSourceService } from "../../../../src/backend/runs/commands/ocr-source-service.js";
import { createStartPlanService, type StartPlanWire } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { createContentAddressedArtifactWriter, inspectArtifactDeletionFile } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import type { ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { StandaloneOcrCanonicalValue } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { ArtifactIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { READING_ID } from "../../../support/fixtures/ocr/source-pages.js";
import { STANDALONE_START_PDF, standaloneRosterWorkbook } from "../../../support/fixtures/ocr/standalone-start.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

async function plannerFixture(assertCurrent?: () => void) {
  const { descriptor } = workflowModuleOf("standalone-ocr");
  const harness = await world.executorHarness({ descriptor });
  const { database, clock, path, profile: { admission } } = harness.authority;
  const { authority } = database;
  const active = authority.runtimeConfig.get();
  assert.ok(active);
  const resolve = (id: string) => id === descriptor.id ? descriptor : undefined;
  const workbooks = createWorkbookLibraryService({ repository: authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const ocrProviderAvailable = () => true;
  const verifyOcrRerunPdf = (ref: ArtifactRef) => {
    assertCurrent?.();
    inspectArtifactDeletionFile(admission, ref);
  };
  const canonical = canonicalChildExecution(harness.deps, database, path, { resolve, options: { workbooks, ocrProviderAvailable, verifyOcrRerunPdf } });
  const plannedIds: string[] = [];
  const service = createStartPlanService({
    authority: database, authorityRead: database, descriptors: { resolve }, workbooks, ocrProviderAvailable, verifyOcrRerunPdf,
    clock, ids: { uuid: () => {
      const id = randomUUID();
      plannedIds.push(id);
      return id;
    } }, planTtlMs: 600_000, plannedBy: LOCAL_OPERATOR_ACTOR_ID,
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
  const plan = (rosterMode?: "saved" | "none", workbookReferences?: readonly unknown[], document: ArtifactRef = upload.artifact, fileName = upload.fileName) => service.plan({
    workflowId: descriptor.id, submissions: [{ ...input, fileName, document, ...(rosterMode === undefined ? {} : { rosterMode }) }],
    dryRun: false, selectedStepKeys: descriptor.timeline.map(step => step.key),
    ...(workbookReferences === undefined ? {} : { workbookReferences }),
  });
  const confirmation = (reviewed: StartPlanWire) => ({
    commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(),
    target: { workflowId: reviewed.workflowId, startPlanId: reviewed.startPlanId, expectedVersion: reviewed.expectedVersion },
    payload: reviewed.fingerprints,
  });
  const confirm = (reviewed: StartPlanWire) => canonical.kernel.execute(confirmation(reviewed));
  const runCommand = (type: "cancel" | "retry" | "delete", run: RunRecord) => canonical.kernel.execute({
    commandId: randomUUID(), family: "run", type, source: "dashboard",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(),
    target: { runId: run.envelope.runId, expectedVersion: run.version },
  });
  const file = join(admission.artifactRoot, `${upload.artifact.sha256}.artifact`);
  return { authority, descriptor, plan, plannedIds, confirm, confirmation, kernel: canonical.kernel, runCommand, workbooks, upload, file };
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

it.each(["unknown", "mismatched"] as const)("refuses Start planning for a PDF reference with %s upload identity", async kind => {
  const { authority, descriptor, plan, plannedIds, upload } = await plannerFixture();
  const document = kind === "unknown" ? { ...upload.artifact, id: ArtifactIdSchema.parse(randomUUID()) }
    : { ...upload.artifact, bytes: upload.artifact.bytes + 1 };
  assert.throws(() => plan("none", undefined, document), { code: "invalid-value", message: /uploaded PDF could not be verified/u });
  assert.equal(plannedIds.length, 1);
  assert.deepEqual(plannedIds.map(id => authority.startPlans.get(id)), [undefined]);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
});

it("refuses a swapped PDF name during planning and confirmation", async () => {
  const { authority, descriptor, plan, upload } = await plannerFixture();
  assert.throws(() => plan("none", undefined, upload.artifact, "other.pdf"), { code: "invalid-value", message: /uploaded PDF could not be verified/u });
  const reviewed = plan("none");
  const stored = authority.startPlans.get(reviewed.startPlanId);
  assert.ok(stored);
  const swapped = { ...authority, ocrReviews: { ...authority.ocrReviews, source: () => ({ ...upload, fileName: "other.pdf" }) } };
  assert.match(standaloneOcrStartPdfRefusal(swapped, descriptor, stored, () => undefined) ?? "", /uploaded PDF could not be verified/u);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
});

it("distinguishes corrupt and missing PDF bytes at Start confirmation", async () => {
  const { authority, descriptor, plan, confirmation, kernel, upload, file } = await plannerFixture();
  const reviewed = plan("none");
  assert.deepEqual(reviewed.refused, []);
  assert.equal(reviewed.planned.length, 1);
  const stored = authority.startPlans.get(reviewed.startPlanId);
  assert.ok(stored);
  const timeline = authority.timelineEvents.highWaterMark();

  const changed = Buffer.from(STANDALONE_START_PDF.replace("Synthetic", "synthetic"));
  assert.equal(changed.byteLength, upload.artifact.bytes);
  writeFileSync(file, JSON.stringify({ ref: upload.artifact, payloadBase64: changed.toString("base64") }));
  await assert.rejects(kernel.executeStart(confirmation(reviewed)), /content digest does not match/u);
  assert.deepEqual(authority.startPlans.get(reviewed.startPlanId), stored);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);

  unlinkSync(file);
  const refused = await kernel.executeStart(confirmation(reviewed));
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.match(refused.message, /uploaded PDF could not be verified/u);
  assert.deepEqual(authority.startPlans.get(reviewed.startPlanId), stored);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
  assert.deepEqual(authority.runSessions.list(), []);
  assert.equal(authority.timelineEvents.highWaterMark(), timeline);
  assert.equal(authority.workbooks.lastUsed(descriptor.id), undefined);
});

it("propagates stale profile custody at Start planning and confirmation", async () => {
  const stale = new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  let current = true;
  const { authority, descriptor, plan, plannedIds, confirmation, kernel } = await plannerFixture(() => {
    if (!current) throw stale;
  });
  const reviewed = plan("none");
  const stored = authority.startPlans.get(reviewed.startPlanId);
  assert.ok(stored);
  current = false;
  assert.throws(() => plan("none"), error => error === stale);
  assert.equal(plannedIds.length, 2);
  assert.equal(authority.startPlans.get(plannedIds[1]), undefined);
  await assert.rejects(kernel.executeStart(confirmation(reviewed)), error => error === stale);
  assert.deepEqual(authority.startPlans.get(reviewed.startPlanId), stored);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
});

it("requires the upload owner for Start and replays the accepted command after the PDF is removed", async () => {
  const { authority, descriptor, plan, confirmation, kernel, file } = await plannerFixture();
  const reviewed = plan("none");
  const foreign = await kernel.executeStart({ ...confirmation(reviewed), requestedBy: "other-actor" });
  assert.ok(foreign.state === "rejected" && foreign.code === "replan-required");
  assert.match(foreign.message, /local operator who reviewed this plan/u);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);

  const request = confirmation(reviewed);
  const first = await kernel.executeStart(request);
  assert.equal(first.state, "applied");
  const runId = singleAppliedRunId(first);
  unlinkSync(file);
  const replay = await kernel.executeStart(structuredClone(request));
  assert.equal(replay.state, "already-applied");
  assert.equal(singleAppliedRunId(replay), runId);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id).map(run => run.envelope.runId), [runId]);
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

it("admits one competing Start while preserving replay and native Retry of the reading", async () => {
  const { authority, descriptor, plan, confirm, confirmation, kernel, runCommand } = await plannerFixture();
  const reviewed = plan("none");
  const competing = plan("none");
  assert.equal(reviewed.planned.length, 1);
  assert.equal(competing.planned.length, 1);
  const request = confirmation(reviewed);
  const runId = singleAppliedRunId(kernel.execute(request));
  const refused = confirm(competing);
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.match(refused.message, /reading ID was already used/u);
  assert.equal(authority.startPlans.get(competing.startPlanId)?.consumedBy, undefined);
  const replay = kernel.execute(structuredClone(request));
  assert.equal(replay.state, "already-applied");
  assert.equal(singleAppliedRunId(replay), runId);
  const run = authority.runs.get(runId);
  assert.ok(run);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [run]);

  assert.equal(runCommand("cancel", run).state, "applied");
  const cancelled = authority.runs.get(runId);
  assert.ok(cancelled);
  assert.equal(runCommand("retry", cancelled).state, "applied");
  const retry = authority.runs.listByWorkflow(descriptor.id).find(candidate => candidate.envelope.retryOf === runId);
  assert.ok(retry);
  assert.equal(retry.envelope.itemId, run.envelope.itemId);
  assert.equal(retry.envelope.attempt, run.envelope.attempt + 1);
  assert.deepEqual(retry.input.parsed, run.input.parsed);
});

it("refuses fresh and previously reviewed Starts for a deleted reading", async () => {
  const { authority, descriptor, plan, confirm, runCommand } = await plannerFixture();
  const reviewed = plan("none");
  const competing = plan("none");
  const runId = singleAppliedRunId(confirm(reviewed));
  const run = authority.runs.get(runId);
  assert.ok(run);
  assert.equal(runCommand("cancel", run).state, "applied");
  const cancelled = authority.runs.get(runId);
  assert.ok(cancelled);
  assert.equal(runCommand("delete", cancelled).state, "applied");
  assert.equal(authority.deletedRuns.get(runId)?.itemId, run.envelope.itemId);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);

  assert.throws(() => plan("none"), { code: "invalid-value", message: /reading ID was already used/u });
  const refused = confirm(competing);
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.match(refused.message, /reading ID was already used/u);
  assert.equal(authority.startPlans.get(competing.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), []);
});
