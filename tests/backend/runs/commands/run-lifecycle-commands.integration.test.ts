import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { it, vi } from "vitest";
import { measureRunDetailReads } from "../../../../scripts/bench/run-detail-lane.js";
import { composeDashboardRuntime } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import type { RuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import type { RuntimePreflightRunnerFactory } from "../../../../src/backend/app/preflight/runtime-runners.js";
import { claimWithPreflight } from "../../../../src/backend/app/preflight/worker-admission.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { READABLE_WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createOcrApprovedSnapshotAdapter } from "../../../../src/backend/processing/providers/ocr-approved-snapshot-adapter.js";
import type { createCommandKernel, CommandKernelDependencies } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createOcrSourceService } from "../../../../src/backend/runs/commands/ocr-source-service.js";
import { aggregateMemberRetryAvailable } from "../../../../src/backend/runs/queries/run-retry.js";
import { createApprovedOcrRecordReader } from "../../../../src/backend/runs/lifecycle/approved-ocr-records.js";
import { createOcrCheckpointPublication } from "../../../../src/backend/runs/lifecycle/ocr-checkpoint-publication.js";
import { assertDelegationRefreshEligible } from "../../../../src/backend/storage/sqlite/delegation-refresh.js";
import type { DashboardReadLanes } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { openDashboardLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { RunContinuationRefusedError } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { CommandExecutor, type CommandExecutionOptions, type CommandExecutionScope } from "../../../../src/dashboard/app/commands/command-executor.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { projectRunLogs, runPanelSnapshot } from "../../../../src/dashboard/state/run-log-adapter.js";
import { ocrForm } from "../../../../src/models/ocr/form-registry.js";
import { OcrApprovedSnapshotSchema, ocrReviewDigest, ocrSnapshotDigest } from "../../../../src/models/ocr/review.js";
import { ItemAttemptHistoryResponseSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { RowRevisionSchema } from "../../../../src/models/dashboard/primitives.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { RunPanelBatchSchema } from "../../../../src/models/dashboard/run-panel-batch.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { ExtractPdfPages, type ExtractPdfPagesOutputSchema } from "../../../../src/models/processing/extraction/extract-pdf-pages.js";
import { runClaim, type RunRecord } from "../../../../src/models/run/record.js";
import { UcpathContactRefusedError } from "../../../../src/models/systems/ucpath/emergency-contacts.js";
import { SearchPersonOrgOutputSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { UCPATH_CONTACT_DISPLAYED_NAME, UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { EmergencyContactInputSchema } from "../../../../src/models/workflows/emergency-contact/input.js";
import { bindManualOcrPageReading } from "../../../../src/models/workflows/ocr/page-accounting.js";
import { OcrApprovalReferenceSchema } from "../../../../src/models/workflows/ocr/result.js";
import { buildOcrSourceManifest, ocrPageInputs } from "../../../../src/models/workflows/ocr/source-manifest.js";
import { PreflightAdmissionRefusal } from "../../../../src/rules/preflight/preflight-admission.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineServiceStore, defineTaskStoreRegistry, type RegisteredTaskStore } from "../../../../src/workflow-kit/task-registry.js";
import { authorizeWorkflowDelegationRefresh, descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import type { z } from "zod";
import { READING_ID, submittedPage } from "../../../support/fixtures/ocr/source-pages.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { testAdmittedWorker, testRunLifecycle } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import contactFixture from "../../../support/fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };
import { createBoundProfileFixture, registerBoundProfile } from "../../../support/helpers/admission-fixture.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { onbaseFilingFixture } from "../../../support/helpers/backend/onbase-filing-fixture.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";
import { duoCeremonyGatesOver } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { healthyCrmDriver, ManualScheduler, recordingLogger, sessionFactoryHarness, sessionManagerFor } from "../../../support/helpers/phase1f-executor-harness.js";
import { emergencyContactModule } from "../../../support/helpers/registered-workflows.js";
const composed = vi.hoisted((): {
  kernels: { deps: CommandKernelDependencies; kernel: ReturnType<typeof createCommandKernel> }[];
  preflights: RuntimePreflight[];
} => ({ kernels: [], preflights: [] }));
const overlappingReads = vi.hoisted(() => ({ tab: crypto.randomUUID(), dispatchFirst: undefined as (() => void) | undefined }));
vi.mock("../../../../src/backend/app/composition/dashboard/write-safety.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/app/composition/dashboard/write-safety.js")>();
  return { ...actual, composeWriteSafety: (input: Parameters<typeof actual.composeWriteSafety>[0]) => {
    const lanes = input.readLanes; assert.ok(lanes);
    const readLanes: DashboardReadLanes = { ...lanes, read(definition, args, options) {
      if (options?.slot?.subscriberId !== overlappingReads.tab) return lanes.read(definition, args, options);
      const first = overlappingReads.dispatchFirst;
      if (first === undefined) return new Promise((resolve, reject) => {
        overlappingReads.dispatchFirst = () => { void lanes.read(definition, args, options).then(resolve, reject); };
      });
      overlappingReads.dispatchFirst = undefined;
      first();
      return lanes.read(definition, args, options);
    } };
    return actual.composeWriteSafety({ ...input, readLanes });
  } };
});
vi.mock("../../../../src/backend/runs/commands/command-kernel.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/runs/commands/command-kernel.js")>();
  return { ...actual, createCommandKernel: (deps: CommandKernelDependencies) => {
    const kernel = actual.createCommandKernel(deps);
    composed.kernels.push({ deps, kernel });
    return kernel;
  } };
});
vi.mock("../../../../src/backend/app/preflight/runtime-admission.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/app/preflight/runtime-admission.js")>();
  return { ...actual, composeRuntimePreflight: (...args: Parameters<typeof actual.composeRuntimePreflight>) => {
    const preflight = actual.composeRuntimePreflight(...args);
    composed.preflights.push(preflight);
    return preflight;
  } };
});
const PEOPLE = [
  { label: "Example, Avery", emplId: "10800000", contactName: "Original Contact 0", correctedContactName: "Released Contact 0" },
  { label: "Example, Blake", emplId: "10800001", contactName: "Original Contact 1", correctedContactName: "Released Contact 1" },
] as const;
const PAGE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64");
const resolveReadable = (workflowId: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor;
function retryCommand(run: RunRecord, clock: TestClock, type: "retry" | "cancel" | "resume" = "retry") {
  return { commandId: randomUUID(), family: "run" as const, type, source: "run-detail" as const, requestedBy: "local-operator",
    requestedAt: clock.now().toISOString(), target: { runId: run.envelope.runId, expectedVersion: run.version } };
}

function createUcpathSession(rejectBoth: boolean) {
  let ticks = Date.parse(contactFixture.page.observedAt);
  const persistence = new Map<string, ReturnType<typeof createDeterministicContactPersistence>>();
  const lookup = new Map<string, string>(PEOPLE.map(person => [person.label, person.emplId]));
  return () => {
    const base = createDeterministicUcpathPersonOrgDriver();
    let active: { eid: string; driver: ReturnType<typeof createDeterministicUcpathPersonOrgDriver> } | undefined;
    const driverFor = (emplId: string, expectedName: string) => {
      if (active?.eid === emplId) return active.driver;
      let store = persistence.get(emplId);
      if (store === undefined) {
        store = createDeterministicContactPersistence(
          UcpathContactPageSnapshotSchema.parse({ ...contactFixture.page, displayedEid: emplId, displayedName: expectedName }),
          () => new Date(++ticks).toISOString(),
        );
        persistence.set(emplId, store);
      }
      const session = store.session();
      active = { eid: emplId, driver: createDeterministicUcpathPersonOrgDriver(undefined, undefined, session.port, session.save) };
      return active.driver;
    };
    return {
      ...base,
      searchPersonOrg: async (input: Parameters<typeof base.searchPersonOrg>[0]) => {
        if (input.kind !== "by-name" || !("name" in input)) throw new Error("expected by-name search");
        const emplId = lookup.get(input.name);
        if (emplId === undefined) throw new Error(`unexpected lookup name ${input.name}`);
        const selected = { emplId, name: input.name, department: "Housing Dining Hospitality", jobTitle: "Fixture employee",
          employeeStatus: "active" as const, hdh: true, hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
        return SearchPersonOrgOutputSchema.parse({ results: [selected], selection: { status: "resolved", selected, candidateEids: [emplId] } });
      },
      readEmergencyContacts: async (input: Parameters<typeof base.readEmergencyContacts>[0]) => {
        if (rejectBoth || input.emplId === PEOPLE[1].emplId) throw new UcpathContactRefusedError("unexpected-contact-page");
        return driverFor(input.emplId, input.expectedName).readEmergencyContacts(input);
      },
      stageEmergencyContact: (input: Parameters<typeof base.stageEmergencyContact>[0], plan: Parameters<typeof base.stageEmergencyContact>[1]) =>
        driverFor(input.emplId, input.expectedName).stageEmergencyContact(input, plan),
      saveEmergencyContact: (input: Parameters<typeof base.saveEmergencyContact>[0], capability: Parameters<typeof base.saveEmergencyContact>[1]) =>
        driverFor(input.emplId, input.expectedName).saveEmergencyContact(input, capability),
      read: (id: Parameters<typeof base.read>[0]) => id === UCPATH_CONTACT_DISPLAYED_NAME && active !== undefined ? active.driver.read(id) : base.read(id),
    };
  };
}

async function openComposedDashboard() {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(profile.workspace, name));
  const runtime = composeProfileRuntime({ admission: profile.machine, clock, hostFacts: { primaryDisplay: null } });
  const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
  assert.equal(active.state, "active");
  if (active.state !== "active") throw new Error("fixture-sign-in-refused");
  const context = runtime.storage.selectedContext(active.token);
  registerBoundProfile(context.admission, profile.machine);
  const transferFaults: string[] = [];
  const faultSink = (line: string) => { if (line.includes("DASHBOARD_TRANSFER_FAILED")) transferFaults.push("transfer-error"); };
  const blockedChecks = new Set<string>(), observedChecks: string[] = [];
  const preflightRunnerFactory: RuntimePreflightRunnerFactory = input =>
    healthyRuntimePreflightRunners(input).map(runner => ({
      ...runner,
      async run(checkContext) {
        observedChecks.push(runner.check);
        if (blockedChecks.has(runner.check)) {
          return { check: runner.check, state: "unhealthy" as const, summary: "Controlled dependency unavailable", impact: "Selected work cannot use it" };
        }
        return runner.run(checkContext);
      },
    }));
  const beforeKernels = composed.kernels.length, beforePreflights = composed.preflights.length;
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  try {
    dashboard = await composeDashboardRuntime({
      lifetimeLock: profile.lifetime, admission: profile.machine, profile: { runtime, token: active.token },
      repoRoot: profile.workspace, clock, isolation: rebuildRuntimeIsolation, env: {},
      backendPortOverride: 0, frontendPortOverride: 0, preflightRunnerFactory,
      workerProcess: { spawn: () => { throw new Error("composition proof must not launch a worker"); }, faultSink },
    });
    const createdKernels = composed.kernels.slice(beforeKernels), createdPreflights = composed.preflights.slice(beforePreflights);
    assert.deepEqual([createdKernels.length, createdPreflights.length], [1, 1]);
    return { profile, clock, runtime, context, dashboard, blockedChecks, observedChecks, transferFaults,
      kernel: createdKernels[0].kernel, kernelDeps: createdKernels[0].deps, preflight: createdPreflights[0],
      async close() {
        try { if (dashboard === undefined) await runtime.logout.close(); else await dashboard.stop(); }
        finally { registerBoundProfile(profile.admission, profile.machine); await profile.close(); }
      },
    };
  } catch (error) {
    try { if (dashboard === undefined) await runtime.logout.close(); else await dashboard.stop(); }
    finally { registerBoundProfile(profile.admission, profile.machine); await profile.close(); }
    throw error;
  }
}

async function seedFinishedEmergencyContactBatch(env: Awaited<ReturnType<typeof openComposedDashboard>>, rejectBoth = false) {
  const { context, clock, profile } = env;
  const { database, admission } = context;
  const filing = await onbaseFilingFixture(2);
  filing.next.unavailable = 1;
  const artifacts = createContentAddressedArtifactWriter({ admission }); await artifacts.ready;
  const artifactReader = createServerVerifiedArtifactReader({ admission }); await artifactReader.ready;
  const workbooks = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const roster = workbooks.create({
    name: "OCR roster", themes: [], hasFormulas: false,
    sheets: [{ id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
      columnBindings: ["eid", "fullName"].map((fieldId, index) => ({ id: fieldId, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
      rows: [{ id: "header", cells: [{ value: "EID" }, { value: "Name" }] }] }],
  });
  database.authority.workbooks.putType({ id: "ocr-roster", name: "OCR roster", keyFieldId: "eid", fields: ["eid", "fullName"], defaultWorkbookId: null });
  workbooks.operatorOperation(roster.libraryId, "set-roster-type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: "ocr-roster", sharePoint: null } });
  const sources = createOcrSourceService({ database, reader: env.kernelDeps.lifecycle, clock, artifacts, artifactReader, assertCurrent: () => admission.assertProfileRuntime() });
  const upload = await sources.upload({ actorId: "local-operator", fileName: "source.pdf", mediaType: "application/pdf", bytes: filing.bytes });
  const image = await artifacts.put(PAGE_PNG, { mediaType: "image/png" });
  const rendered: z.output<typeof ExtractPdfPagesOutputSchema> = { pageCount: 2, pages: [{ sourcePage: 1, image }, { sourcePage: 2, image }] };
  const render = defineTask(ExtractPdfPages, { sessions: [], async run({ ctx }) {
    ctx.recordData(Object.entries(rendered).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return rendered;
  } });
  const entries: readonly RegisteredTaskStore[] = [...taskStoreRegistry.stores.filter(store => store.namespace !== "extraction"), defineServiceStore("extraction", { render })];
  const tasks = entries.flatMap(store => Object.values(store.tasks));
  const stores = defineTaskStoreRegistry(entries, { scenarioIds: [...new Set(tasks.flatMap(task => task.contract.scenarios))], tasks: tasks.map(task => ({ id: task.contract.id, effect: task.contract.effect })) });
  const sessions = sessionFactoryHarness({ onbase: filing.session(() => clock), ucpath: createUcpathSession(rejectBoth), crm: () => ({ ...healthyCrmDriver(), async searchOnboardingRecords() { return []; } }) });
  const manager = await sessionManagerFor(sessions, clock, undefined, { duoCeremony: duoCeremonyGatesOver(database, clock),
    screenshotCapture: { capture: async captureContext => { assert.equal(captureContext.screenshot.state, "available"); } } });
  try {
    const scheduler = new ManualScheduler(clock, 0);
    const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
    const log = recordingLogger().log;
    const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
    const writeSequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores, authority: database, sessions: manager, emitter, clock, ids: { uuid: randomUUID }, scheduler, taskDeadlineMs: 60_000, operator: "local-operator", log });
    const canonical = canonicalChildExecution({ lifecycle: testRunLifecycle(database, clock), descriptor: emergencyContactModule.descriptor, stores, authority: database, sessions: manager, emitter, clock, ids: sequentialIdFactory("b"), scheduler, taskDeadlineMs: 60_000, log, artifacts, writeSequencer },
      database, profile.path, { resolve: resolveReadable, checkpointPublication: createOcrCheckpointPublication, options: {
        workbooks,
        resources: (reader, run) => {
          assert.ok(runClaim(run));
          const descriptor = resolveReadable(run.envelope.workflow); assert.ok(descriptor);
          const needsNotes = descriptorRuntimeNodes(descriptor).some(node => node.kind === "transaction");
          return { ...(needsNotes ? { taskNotes: notes } : {}), providers: { configSnapshots: database.authority.configSnapshots, idFactory: { next: () => randomUUID() },
            adapters: { "ocr.approved-snapshot": createOcrApprovedSnapshotAdapter({ clock, reader: createApprovedOcrRecordReader({ database, run, reader, resolveDescriptor: resolveReadable, assertCurrent: () => admission.assertProfileRuntime() }) }) } } };
        },
      } });
    const manifest = buildOcrSourceManifest(upload.artifact, rendered);
    const readings = ocrPageInputs(manifest, READING_ID, "emergency-contact").map((page, index) => {
      const person = PEOPLE[index];
      const base = submittedPage(page, person.label, ocrForm("emergency-contact").pageKinds[0]);
      const valid = { ...base, source: { kind: "operator" as const, actorId: "local-operator" }, record: base.record === null ? null : { answers: { ...base.record.answers, "contact.name": { state: "read" as const, raw: person.contactName, confidence: 0.9 } } } };
      const corrected = { ...valid, record: valid.record === null ? null : { answers: { ...valid.record.answers, "contact.name": { state: "read" as const, raw: person.correctedContactName, confidence: 1 } } } };
      return { reading: bindManualOcrPageReading(page, "local-operator", valid), corrected: bindManualOcrPageReading(page, "local-operator", corrected).extraction.record };
    });
    const submission = EmergencyContactInputSchema.parse({ document: upload.artifact, readingId: READING_ID, roster: null, onbaseFiling: "file",
      reading: { kind: "manual", actorId: "local-operator", assertions: readings.map(({ reading }) => ({ sourcePage: reading.input.sourcePage, extraction: reading.extraction })) } });
    const workbookReferences = [{ entry: 1, libraryId: roster.libraryId, sheetId: "people", expectedVersion: workbooks.read(roster.libraryId).version }];
    const parentRun = canonical.start(emergencyContactModule.descriptor, submission, { dryRun: false, workbookReferences });
    const signal = new AbortController().signal;
    const settleRoot = async () => {
      for (let step = 0; step < 20; step += 1) {
        const current = database.authority.runs.get(parentRun.envelope.runId); assert.ok(current);
        if (current.lifecycle.state === "terminal") {
          assert.equal(current.lifecycle.outcome, "done");
          return current;
        }
        await canonical.step(parentRun, signal);
      }
      throw new Error("batch must settle");
    };
    await canonical.execute(parentRun, signal);
    const ocrRun = database.authority.runs.listChildren(parentRun.envelope.runId).find(child => child.envelope.workflow === "ocr");
    assert.ok(ocrRun);
    assert.equal(ocrRun.lifecycle.state, "parked-gate");
    approveOcrReview(env, ocrRun, readings);
    const settledRoot = await settleRoot();
    const members = database.authority.runs.listChildren(parentRun.envelope.runId).filter(child => child.envelope.workflow === "emergency-contact-member");
    return {
      root: settledRoot, members, settleRoot,
      step: () => canonical.step(parentRun, signal),
      async [Symbol.asyncDispose]() { await manager.closeAll("worker-stop"); },
    };
  } catch (error) {
    await manager.closeAll("worker-stop");
    throw error;
  }
}

function composedCommandExecutor(env: Awaited<ReturnType<typeof openComposedDashboard>>, sharedParent?: string) {
  const client = createDashboardClient({ baseUrl: `http://127.0.0.1:${env.dashboard.port}`, fetchImpl: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("connection", "close");
    if (sharedParent !== undefined && new URL(url).pathname === `/api/v1/runs/${sharedParent}`) headers.set("x-relay-tab", overlappingReads.tab);
    return fetch(url, { ...init, headers });
  } });
  const day = searchPartitionDay(env.clock.now());
  const scope: CommandExecutionScope = { actorId: "local-operator", client, authority: {}, dayRequest: { day } };
  const readback: CommandExecutionOptions["readback"] = (command, reply) => verifyShellCommandEffect(client, day, command, reply);
  const executor = new CommandExecutor(() => scope);
  return (request: unknown) => executor.execute(request, { scope, readback });
}

function approveOcrReview(
  env: Awaited<ReturnType<typeof openComposedDashboard>>,
  ocrRun: RunRecord,
  readings: readonly { readonly corrected: ReturnType<typeof bindManualOcrPageReading>["extraction"]["record"] }[],
) {
  const { context: { database }, clock, kernel } = env;
  for (const [index, person] of PEOPLE.entries()) {
    const review = database.authority.ocrReviews.latest(ocrRun.envelope.runId); assert.ok(review);
    const record = review.records[index], fields = readings[index]?.corrected;
    assert.ok(record && fields);
    assert.equal(kernel.execute({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "ocr-review", type: "correct-ocr-record", target: { runId: ocrRun.envelope.runId, expectedRevision: index + 1 },
      payload: { recordId: record.recordId, fields, assertedEid: person.emplId, contactAddress: { kind: "explicit",
        fields: { address1: null, address2: null, city: null, state: null, postalCode: null, country: "United States" } } } }).state, "applied");
  }
  const review = database.authority.ocrReviews.latest(ocrRun.envelope.runId); assert.ok(review);
  const currentOcr = database.authority.runs.get(ocrRun.envelope.runId); assert.ok(currentOcr);
  const approvalId = randomUUID();
  const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: approvalId, sourceRunId: currentOcr.envelope.runId, revision: review.revision,
    reviewDigest: ocrReviewDigest(review), selectedRecordIds: review.records.map(record => record.recordId), records: review.records,
    approvedBy: "local-operator", approvedAt: clock.now().toISOString() });
  assert.equal(kernel.execute({ commandId: approvalId, requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "gate", type: "resolve-gate", target: { runId: currentOcr.envelope.runId, gateId: "approve-records", expectedVersion: currentOcr.version },
    payload: { result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: { snapshotId: approvalId, sourceRunId: currentOcr.envelope.runId, revision: review.revision, digest: ocrSnapshotDigest(snapshot) } },
      ocrApproval: { expectedRevision: review.revision, reviewDigest: ocrReviewDigest(review), selectedRecordIds: snapshot.selectedRecordIds } } }).state, "applied");
}

async function assertChildStartsRefused(env: Awaited<ReturnType<typeof openComposedDashboard>>) {
  const { context, clock, dashboard, kernel, preflight } = env;
  const origin = `http://127.0.0.1:${String(dashboard.port)}`;
  const activeRuntime = context.database.authority.runtimeConfig.get(); assert.ok(activeRuntime);
  for (const childWorkflow of ["emergency-contact-member", "onbase"] as const) {
    assert.throws(() => preflight.currentScope(childWorkflow), (error: unknown) => error instanceof PreflightAdmissionRefusal && error.reason === "scope-mismatch");
    const planned = await fetch(`${origin}/api/v1/start-plans`, { method: "POST", headers: { origin, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ workflowId: childWorkflow, submissions: [{}], dryRun: true }) });
    assert.equal(planned.status, 404);
    const started = kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "run-start", requestedBy: "local-operator",
      requestedAt: clock.now().toISOString(), target: { workflowId: childWorkflow, startPlanId: randomUUID(), expectedVersion: 1 },
      payload: { descriptorFingerprint: "a".repeat(64), configFingerprint: activeRuntime.configFingerprint, ingressSchemaHash: "b".repeat(64),
        canonicalInputSchemaHash: "c".repeat(64), inputFingerprint: "d".repeat(64) } });
    assert.ok(started.state === "rejected" && started.code === "target-not-found", JSON.stringify(started));
  }
}

async function assertRetriedChildClaimPreflight(env: Awaited<ReturnType<typeof openComposedDashboard>>, retried: RunRecord, poolIndex: number) {
  const { context, clock, profile, kernelDeps, preflight, blockedChecks, observedChecks } = env;
  const { database } = context;
  const { workerId } = testAdmittedWorker(database, clock, { path: profile.path, workflow: "emergency-contact", poolIndex, browserSystems: ["ucpath", "onbase"] });
  const activeRuntime = database.authority.runtimeConfig.get(); assert.ok(activeRuntime);
  const runtimeConfig = { generation: activeRuntime.generation, settingsRevision: activeRuntime.settingsRevision,
    settingsFingerprint: activeRuntime.settingsFingerprint, configFingerprint: activeRuntime.configFingerprint };
  const attemptClaim = () => claimWithPreflight({
    preflight, signal: new AbortController().signal,
    candidateCurrent: run => database.authority.runs.get(run.envelope.runId)?.version === run.version,
    prepareRun: async () => undefined,
    claim: admit => kernelDeps.lifecycle.claimNext({ commandId: randomUUID(), workflow: "emergency-contact", workerId, runtimeConfig }, admit),
  });
  blockedChecks.add("secrets.ucpath-sso");
  observedChecks.length = 0;
  const blocked = await attemptClaim();
  assert.equal(blocked.state, "preflight-refused");
  if (blocked.state !== "preflight-refused") throw new Error("unhealthy child claim must be refused");
  assert.equal(blocked.code, "PREFLIGHT_BLOCKED");
  assert.equal(blocked.runId, retried.envelope.runId);
  assert.equal(database.authority.runs.get(retried.envelope.runId)?.lifecycle.state, "queued");
  blockedChecks.delete("secrets.ucpath-sso");
  clock.advanceWall(61_000);
  clock.advanceMonotonic(61_000);
  observedChecks.length = 0;
  const claimed = await attemptClaim();
  assert.equal(claimed.state, "applied", JSON.stringify(claimed));
  if (claimed.state !== "applied") throw new Error("healthy child claim must apply");
  assert.equal(claimed.run.envelope.runId, retried.envelope.runId);
  assert.equal(claimed.run.lifecycle.state, "claimed");
  const expectedChecks = requiredPreflightChecks(preflight.runScope(retried.envelope).requestedCapabilities);
  for (const check of expectedChecks) assert.ok(observedChecks.includes(check), `missing check ${check}`);
  return claimed.run;
}

function assertMemberRetryHeldBehindFiling(env: Awaited<ReturnType<typeof openComposedDashboard>>,
  { root, failedMember, retriedFiling }: Readonly<{ root: RunRecord; failedMember: RunRecord; retriedFiling: RunRecord }>) {
  const { context: { database }, clock, kernel, kernelDeps } = env;
  const rootBefore = database.authority.runs.get(root.envelope.runId); assert.ok(rootBefore);
  const membersBefore = database.authority.runs.listChildren(root.envelope.runId).length;
  assert.equal(aggregateMemberRetryAvailable(database.authority, kernelDeps.lifecycle, failedMember, resolveReadable), false);
  const refused = kernel.execute(retryCommand(failedMember, clock));
  assert.equal(refused.state, "rejected", JSON.stringify(refused));
  const owner = resolveReadable(rootBefore.envelope.workflow); assert.ok(owner);
  assert.throws(() => assertDelegationRefreshEligible(database.authority, rootBefore, authorizeWorkflowDelegationRefresh(owner, rootBefore)),
    (error: unknown) => error instanceof RunContinuationRefusedError && error.message === "delegation-refresh-owner-ineligible");
  assert.equal(database.authority.runs.get(root.envelope.runId)?.version, rootBefore.version);
  assert.equal(database.authority.runs.listChildren(root.envelope.runId).length, membersBefore);
  assert.notEqual(database.authority.runs.get(retriedFiling.envelope.runId)?.lifecycle.state, "terminal");
}

function freshGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { agent: false, headers }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      response.on("end", () => {
        if (response.statusCode === undefined) reject(new Error(`no status for ${url}`));
        else resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") });
      });
      response.on("error", reject);
    }).on("error", reject);
  });
}

it("classifies member read causes without echoing diagnostic text", () => {
  assert.equal(readCause(["DashboardReadModelError; synthetic", "ModelRefusalError"]), "model-refusal");
  assert.equal(readCause(["DashboardReadModelError; TimeoutError", "DOMException"]), "timeout");
  assert.equal(readCause(["DashboardReadModelError; AbortError", "DOMException"]), "abort");
  assert.equal(readCause(["synthetic TimeoutError"]), "other");
  assert.equal(readCause(["DashboardReadModelError; TimeoutError", "ModelRefusalError"]), "model-refusal");
});
function readCause(messages: readonly (string | undefined)[]) {
  if (messages.includes("ModelRefusalError")) return "model-refusal";
  if (messages.includes("DashboardReadModelError; TimeoutError")) return "timeout";
  if (messages.includes("DashboardReadModelError; AbortError")) return "abort";
  return "other";
}
function failedReadCause({ stateRoot, admission }: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  const reader = openDashboardLogReader(stateRoot, admission.profileBinding, 1);
  try {
    const events = reader.page({ after: Math.max(0, reader.highWaterMark() - 500) }).flatMap(({ payload }) =>
      payload.kind === "debug" && payload.event.category === "http" && payload.event.status === 503 ? [payload.event] : []);
    const outcome = events.findLast(event => event.method === "GET" && event.reason === "operation-failed" && event.route?.startsWith("/api/v1/runs/"));
    if (outcome?.code !== "DASHBOARD_READ_MODEL_UNAVAILABLE") return "other";
    return readCause(events.filter(event => event.correlationId === outcome.correlationId && event.reason === "request-cause").map(event => event.message));
  } finally { reader.close(); }
}

async function assertRunReadsServe(env: Awaited<ReturnType<typeof openComposedDashboard>>, runIds: readonly [string, string, string]) {
  const origin = `http://127.0.0.1:${String(env.dashboard.port)}`;
  const failures: string[] = [];
  for (const [index, role] of (["original", "retried", "root"] as const).entries()) {
    const runId = runIds[index];
    const read = async (route: "detail" | "panel" | "logs" | "attempt-history", path: string, check: (value: unknown) => void) => {
      let cause = "transport";
      try {
        const response = await freshGet(`${origin}/api/v1/runs/${path}`, { origin });
        cause = response.status === 503 ? "503 diagnostic-unavailable" : "invalid-response";
        if (response.status === 503) failures.push(`${role} ${route} 503 ${failedReadCause(env.profile)}`);
        else if (response.status !== 200) failures.push(`${role} ${route} http-error`);
        else check(JSON.parse(response.body));
      } catch { failures.push(`${role} ${route} ${cause}`); }
    };
    await read("detail", runId, value => assert.equal(RunDetailWireSchema.parse(value).runId, runId));
    await read("panel", `panels?ids=${runId}`, value => assert.equal(RunPanelBatchSchema.parse(value)[0]?.detail.runId, runId));
    await read("logs", `${runId}/logs`, value => assert.equal(RunDetailSectionResponseSchema.parse(value).section, "logs"));
    await read("attempt-history", `${runId}/attempt-history`, value => { ItemAttemptHistoryResponseSchema.parse(value); });
  }
  assert.deepEqual(failures, [], [...failures, ...env.transferFaults].join("\n"));
}

async function assertFailedMemberLogs(env: Awaited<ReturnType<typeof openComposedDashboard>>, member: RunRecord) {
  const { runId, enqueuedAt, workflow: workflowId, attempt, traceId } = member.envelope;
  const origin = `http://127.0.0.1:${String(env.dashboard.port)}`;
  const { panel } = await measureRunDetailReads(origin, runId, searchPartitionDay(new Date(enqueuedAt)));
  assert.equal(panel.value.detail.rowRevision, member.version, "Logs must serve the settled attempt");
  const snapshot = runPanelSnapshot({ runId, workflowId, attempt, traceId, rowRevision: RowRevisionSchema.parse(member.version) }, panel.value);
  const { steps } = projectRunLogs(snapshot, { artifactUrl: id => `/artifacts/${id}` });
  const failure = steps.flatMap(step => step.entries).find(entry => entry.kind === "decision" && entry.decision.state === "failed");
  assert.ok(failure?.kind === "decision");
  assert.match(failure.decision.message ?? "", /UCPath did not show the Emergency Contact page/u);
}

async function assertDistinctAttemptReads(env: Awaited<ReturnType<typeof openComposedDashboard>>, runIds: readonly [string, string]) {
  const origin = `http://127.0.0.1:${String(env.dashboard.port)}`;
  const reads = await Promise.all(runIds.map(async runId => {
    const response = await freshGet(`${origin}/api/v1/runs/${runId}`, { origin, "x-relay-tab": overlappingReads.tab });
    return { runId, ...response };
  }));
  for (const read of reads) {
    assert.equal(read.status, 200, read.body);
    assert.equal(RunDetailWireSchema.parse(JSON.parse(read.body)).runId, read.runId);
  }
}

function releaseClaimedRuns(lifecycle: CommandKernelDependencies["lifecycle"], claimedRuns: RunRecord[]) {
  for (const held of claimedRuns.splice(0)) {
    const claim = runClaim(held);
    if (claim === undefined) continue;
    const released = lifecycle.requeue({ commandId: randomUUID(), runId: held.envelope.runId, expectedVersion: held.version,
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, cause: "reassign" });
    assert.equal(released.state, "applied");
  }
}

it("admits child-only Retry through the composed dashboard while keeping direct starts refused and worker preflight enforced", async () => {
  const env = await openComposedDashboard();
  const claimedRuns: RunRecord[] = [];
  try {
    await using batch = await seedFinishedEmergencyContactBatch(env);
    const { root, members } = batch;
    const { context, clock, kernel, kernelDeps } = env;
    const { database } = context;
    const doneMember = members.find(member => member.lifecycle.state === "terminal" && member.lifecycle.outcome === "done");
    const failedMember = members.find(member => member.lifecycle.state === "terminal" && member.lifecycle.outcome === "failed");
    assert.ok(doneMember && failedMember);
    const failedFiling = database.authority.runs.listChildren(doneMember.envelope.runId).find(child => child.envelope.workflow === "onbase" && child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
    assert.ok(failedFiling);
    await assertChildStartsRefused(env);
    const latestRoot = database.authority.runs.get(root.envelope.runId); assert.ok(latestRoot);
    const rootWithoutPreflight = kernel.execute(retryCommand(latestRoot, clock));
    assert.ok(rootWithoutPreflight.state === "rejected" && rootWithoutPreflight.code === "capability-unavailable", JSON.stringify(rootWithoutPreflight));
    assert.equal(database.authority.runs.get(root.envelope.runId)?.version, latestRoot.version);

    const latestFiling = database.authority.runs.get(failedFiling.envelope.runId); assert.ok(latestFiling);
    const filingRetry = retryCommand(latestFiling, clock);
    const filingApplied = kernel.execute(filingRetry);
    assert.equal(filingApplied.state, "applied", JSON.stringify(filingApplied));
    assert.equal(kernel.execute(filingRetry).state, "already-applied");
    const retriedFiling = database.authority.runs.listChildren(doneMember.envelope.runId).find(child => child.envelope.retryOf === failedFiling.envelope.runId);
    assert.ok(retriedFiling);
    assert.equal(retriedFiling.envelope.workflow, "onbase");
    assert.equal(retriedFiling.lifecycle.state, "queued");
    assertMemberRetryHeldBehindFiling(env, { root, failedMember, retriedFiling });
    claimedRuns.push(await assertRetriedChildClaimPreflight(env, retriedFiling, 1));
    releaseClaimedRuns(kernelDeps.lifecycle, claimedRuns);
    assertMemberRetryHeldBehindFiling(env, { root, failedMember, retriedFiling });
    const queuedFiling = database.authority.runs.get(retriedFiling.envelope.runId); assert.ok(queuedFiling);
    const stopped = kernel.execute(retryCommand(queuedFiling, clock, "cancel"));
    assert.equal(stopped.state, "applied", JSON.stringify(stopped));
    const settledFiling = database.authority.runs.get(retriedFiling.envelope.runId);
    assert.ok(settledFiling?.lifecycle.state === "terminal" && settledFiling.lifecycle.outcome === "cancelled", JSON.stringify(settledFiling?.lifecycle));
    assert.equal(aggregateMemberRetryAvailable(database.authority, kernelDeps.lifecycle, failedMember, resolveReadable), true);
    const memberRetry = retryCommand(failedMember, clock);
    const memberApplied = await composedCommandExecutor(env)({ ...memberRetry, source: "queue" });
    assert.equal(memberApplied.kind, "confirmed", memberApplied.kind === "confirmed" ? "Member Retry" : memberApplied.feedback.code);
    assert.equal(kernel.execute({ ...memberRetry, source: "dashboard" }).state, "already-applied");
    const retriedMember = database.authority.runs.listChildren(root.envelope.runId).find(child => child.envelope.retryOf === failedMember.envelope.runId);
    assert.ok(retriedMember);
    assert.equal(retriedMember.envelope.workflow, "emergency-contact-member");
    assert.equal(retriedMember.lifecycle.state, "queued");
    claimedRuns.push(await assertRetriedChildClaimPreflight(env, retriedMember, 2));
  } finally {
    releaseClaimedRuns(env.kernelDeps.lifecycle, claimedRuns);
    await env.close();
  }
});

it("serves the original and replacement member Logs after a retried member fails again", async () => {
  const env = await openComposedDashboard();
  try {
    await using batch = await seedFinishedEmergencyContactBatch(env, true);
    const { root, members: [failedMember] } = batch;
    const { context: { database }, clock, kernel } = env;
    assert.ok(failedMember);
    const applied = kernel.execute(retryCommand(failedMember, clock));
    assert.equal(applied.state, "applied", JSON.stringify(applied));
    const retriedMember = database.authority.runs.listChildren(root.envelope.runId).find(child => child.envelope.retryOf === failedMember.envelope.runId);
    assert.ok(retriedMember);
    await assertRunReadsServe(env, [failedMember.envelope.runId, retriedMember.envelope.runId, root.envelope.runId]);
    const execution = await batch.step();
    assert.equal(execution.run.envelope.runId, retriedMember.envelope.runId);
    assert.equal(execution.outcome.state, "failed");
    const pausedRoot = database.authority.runs.get(root.envelope.runId); assert.ok(pausedRoot);
    assert.equal(pausedRoot.pause?.state, "paused");
    const resumed = kernel.execute(retryCommand(pausedRoot, clock, "resume"));
    assert.equal(resumed.state, "applied", JSON.stringify(resumed));
    await batch.settleRoot();
    const settledMember = database.authority.runs.get(retriedMember.envelope.runId); assert.ok(settledMember);
    await assertFailedMemberLogs(env, failedMember);
    await assertFailedMemberLogs(env, settledMember);
    await assertDistinctAttemptReads(env, [failedMember.envelope.runId, settledMember.envelope.runId]);
  } finally { await env.close(); }
});

it("confirms both same-tab Retry commands when two failed members reopen a shared parent", async () => {
  const env = await openComposedDashboard();
  try {
    await using batch = await seedFinishedEmergencyContactBatch(env, true);
    assert.deepEqual(batch.members.map(member => member.lifecycle.state === "terminal" && member.lifecycle.outcome), ["failed", "failed"]);
    const execute = composedCommandExecutor(env, batch.root.envelope.runId);
    const outcomes = await Promise.all(batch.members.map(member => execute({ ...retryCommand(member, env.clock), source: "queue" })));
    assert.deepEqual(outcomes.map(({ reply }) => reply !== undefined && "state" in reply && reply.state), ["applied", "applied"]);
    assert.deepEqual(outcomes.map(outcome => outcome.cause instanceof DashboardClientError ? outcome.cause.code : outcome.kind), ["confirmed", "confirmed"]);
  } finally { await env.close(); }
});
