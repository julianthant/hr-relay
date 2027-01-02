import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { buffer } from "node:stream/consumers";
import { ARTIFACT_COLLECTION_MEDIA_TYPE } from "../../../src/models/artifacts/artifacts.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { crmDocDownloadModule } from "../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { it } from "vitest";
import { deriveRunEvidenceReceipt } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { deriveEvidenceEntryId } from "../../../src/models/trust/evidence-identity.js";
import type { AnyWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { createRunResourcesFactory } from "../../../src/backend/app/composition/worker/run-resources.js";
import { composeWorkerArtifactProjector } from "../../../src/backend/app/composition/worker/artifact-output.js";
import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildRunDetail, buildRunSection } from "../../../src/backend/runs/queries/run-detail.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { createContentAddressedArtifactWriter } from "../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { WorkbookLibraryError } from "../../../src/backend/workbooks/workbook-library-error.js";
import { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { createDeterministicCrmOnboardingDriver } from "../../../src/backend/systems/crm/driver/fake.js";
import { executeClaimedRun } from "../../../src/backend/runtime/execution/run-executor.js";
import { WorkerSessionManager } from "../../../src/backend/runtime/workers/worker-sessions.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { createRunWorkbookService, buildRunWorkbookSection, authenticateWorkbookReferenceExecution, authenticateWorkbookReferenceChoice } from "../../../src/backend/runs/workbooks.js";
import { createTimelineEmitter } from "../../../src/backend/storage/events/timeline-emitter.js";
import { runQueuedSpanEvent } from "../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { CrmReadOnboardingRecord } from "../../../src/models/systems/crm/read-onboarding-record.js";
import { CrmReadOnboardingDates } from "../../../src/models/systems/crm/read-onboarding-dates.js";
import { ReadCrmWorksheetArchives } from "../../../src/models/workflows/crm-doc-download/read-worksheet-archives.js";
import { decodeWorkbookReference } from "../../../src/models/processing/workbooks/read-reference.js";
import { ReadCrmDocumentRows, CrmDocumentRowsSchema, CrmDocumentRowChoiceSchema } from "../../../src/models/workflows/crm-doc-download/read-document-rows.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint } from "../../../src/models/workflow/gates.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../../src/models/workflows/onboarding/roster.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../src/models/workflows/crm-doc-download/documents.js";
import { WorkerIdSchema, WorkflowIdSchema, ActorIdSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { foundationFixture } from "../../support/helpers/database-foundation/fixtures.js";
import { ManualScheduler, sessionFactoryHarness, recordingLogger } from "../../support/helpers/phase1f-executor-harness.js";
import { createCommandKernelTestWorld } from "../../support/helpers/backend/command-kernel-harness.js";
import { singleAppliedRunId } from "../../support/fixtures/operator-command-fixtures.js";
import { testRunLifecycle, testRunService, testWorkerPorts } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { sequentialIdFactory } from "../../support/fixtures/phase1f-run-fixtures.js";
import { duoCeremonyGatesOver } from "../../support/helpers/duo-ceremony-fixtures.js";
import { assertMismatchedRunRefusesRowChoices } from "../../support/helpers/backend/mismatched-row-choice.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { importWorkbook } from "../../../src/rules/spreadsheets/workbook-io.js";
import { CRM_DOCUMENT_RECORDS_FIXTURE, crmDocumentWorkbookFixture } from "../../support/fixtures/crm-doc-download.js";

async function runCrm(mode: "complete" | "ambiguous" | "stale-choice" | "missing" | "download-failed" | "retry-download" | "cancelled" | "split" | "split-blank" | "manual-search" | "manual-package" | "manual-reference",
  descriptor: AnyWorkflowDescriptor = crmDocDownloadModule.descriptor,
  inspect?: (world: { f: Awaited<ReturnType<typeof foundationFixture>>; runId: string; itemId: string }) => void) {
  const f = await foundationFixture(), controller = new AbortController();
  const world = createCommandKernelTestWorld();
  let manager: WorkerSessionManager | undefined, resources: ReturnType<typeof createRunResourcesFactory> | undefined;
  try {
    const h = await world.createHarness(undefined, { profile: f.profile, descriptors: [descriptor], publishQueued: (run, publication) => {
      assert.ok(publication);
      createTimelineEmitter({ repository: h.database.authority.timelineEvents, clock: f.clock }).emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
    } });
    const manualOmission = mode === "manual-package" || mode === "manual-reference";
    const ambiguous = mode === "ambiguous" || mode === "stale-choice";
    using files = manualOmission ? bindFixtureLogFiles(f.db, f.profile) : undefined;
    using _kernelLogs = files === undefined ? undefined : { [Symbol.dispose]: h.database.bindLogPublisher(files.publish) };
    h.clock.setWall(f.clock.now());
    const library = createWorkbookLibraryService({ repository: h.database.authority.workbooks, clock: f.clock, sync: unexpectedWorkbookSync });
    const prepareWorkbooks = async () => {
      let libraryId: string, workbookReferences: { entry: number; libraryId: string; sheetId: string; expectedVersion: number }[];
      if (mode === "split") {
        const headers = [...CRM_DOCUMENT_ROSTER_FIELDS];
        const csvLibrary = async (name: string, dataRows: readonly (readonly string[])[]) => {
          const csv = [headers.join(","), ...dataRows.map(row => [...row, "", "", ""].join(","))].join("\n");
          const imported = await importWorkbook(name, new TextEncoder().encode(csv).buffer);
          const sheet = imported.sheets[0]; assert.ok(sheet);
          assert.equal(sheet.id, "csv");
          assert.deepEqual(sheet.rows.map(row => row.id), ["row-0", ...dataRows.map((_, index) => `row-${String(index + 1)}`)]);
          const saved = library.create({ ...imported, sheets: [{ ...sheet, headerRow: 1,
            columnBindings: headers.map((fieldId, index) => ({ id: `column-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
            rows: sheet.rows.map((row, rowIndex) => rowIndex === 0 ? row : { ...row, cells: row.cells.map((cell, index) => index >= 4 ? { value: null } : cell) }) }] });
          assert.equal(library.metadata(saved.libraryId).typeId, "general");
          return saved;
        };
        const first = await csvLibrary("First.csv", [["two@example.test", "Second", "Fixture", ""], ["one@example.test", "Legal", "Fixture", ""]]);
        const second = await csvLibrary("Second.csv", [["one@example.test", "Other", "Fixture", ""]]);
        const reference = (id: string) => ({ entry: 1, libraryId: id, sheetId: "csv", expectedVersion: library.read(id).version });
        libraryId = first.libraryId;
        workbookReferences = [reference(first.libraryId), reference(second.libraryId)];
      } else {
        const workbook = crmDocumentWorkbookFixture(ambiguous);
        const selectedSheet = workbook.sheets[0], secondSheet = workbook.sheets[1]; assert.ok(selectedSheet && secondSheet);
        if (mode === "split-blank") {
          const first = selectedSheet.rows[1]; assert.ok(first);
          secondSheet.rows.push(structuredClone(first));
          first.cells[1] = { value: null };
        } else {
          selectedSheet.rows.push(...structuredClone(secondSheet.rows.slice(1)));
        }
        if (ambiguous) {
          const first = selectedSheet.rows.find(row => row.id === "duplicate"), second = secondSheet.rows[1]; assert.ok(first && second);
          first.cells[1] = { value: "Different" };
          const conflict = { ...structuredClone(second), id: "duplicate-two" };
          conflict.cells[1] = { value: "Different" };
          selectedSheet.rows.push(conflict);
        }
        if (mode === "missing") { const row = workbook.sheets[0]?.rows[1]; assert.ok(row); row.cells[0] = { value: "missing@example.test" }; }
        const saved = library.create(workbook);
        libraryId = saved.libraryId;
        library.putType({ id: ONBOARDING_ROSTER_TYPE_ID, name: "Onboarding roster", keyFieldId: "email", fields: [...CRM_DOCUMENT_ROSTER_FIELDS], defaultWorkbookId: null });
        library.operatorOperation(libraryId, "type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: ONBOARDING_ROSTER_TYPE_ID, sharePoint: null } });
        workbookReferences = [{ entry: 1, libraryId, sheetId: selectedSheet.id, expectedVersion: library.read(libraryId).version }];
        if (mode === "complete" || mode === "split-blank") workbookReferences.push({ ...workbookReferences[0], sheetId: secondSheet.id });
      }
      return { libraryId, workbookReferences };
    };
    const { libraryId, workbookReferences } = await prepareWorkbooks();
    const startRun = () => {
      const planner = createStartPlanService({ authority: h.database, authorityRead: h.database, clock: f.clock, ids: h.plannerIds,
        descriptors: { resolve: id => id === descriptor.id ? descriptor : undefined }, planTtlMs: 600000, workbooks: library, plannedBy: "local-operator",
        configFingerprint: f.snapshot.fingerprint, configSnapshotId: f.snapshot.configSnapshotId });
      const startRequest = { workflowId: descriptor.id, submissions: [{ people: "10000001;two@example.test" }], dryRun: false, workbookReferences };
      const stepOmissions = mode === "manual-search"
        ? [{ step: "search-records", facts: { records: "one | 10000001 | one@example.test | ; two | | two@example.test | other@example.test" } }]
        : mode === "manual-package" ? [{ step: "package-worksheets", facts: {} }]
          : mode === "manual-reference" ? [
            { step: "reference", facts: { worksheetRows: "July 6, rows 2 and 3" } },
            { step: "read-idocs", facts: { pdfFileNames: "Signed Offer Letter.pdf" } },
            { step: "package-worksheets", facts: {} },
          ] : undefined;
      if (mode === "manual-search") {
        const selectedStepKeys = ["reference", "read-idocs", "package-worksheets"];
        assert.throws(() => planner.plan({ ...startRequest, selectedStepKeys }), /no typed facts/);
        assert.throws(() => planner.plan({ ...startRequest, selectedStepKeys,
          stepOmissions: [{ step: "search-records", facts: { records: "one | 10000001 | invalid email |" } }],
        }), /omission facts are invalid at: records/);
        for (const [records, reason] of [
          ["one | 10000001 | one@example.test | ; one | | two@example.test |", /omission facts are invalid at: records/],
          ["one | 10000001 | one@example.test |", /one CRM record per requested person/],
          ["one | 10000001 | one@example.test | ; two | | other@example.test |", /Match the requested people in input order/],
        ] as const) {
          assert.throws(() => planner.plan({ ...startRequest, selectedStepKeys,
            stepOmissions: [{ step: "search-records", facts: { records } }],
          }), reason);
        }
        assert.deepEqual(h.database.authority.runs.listByWorkflow(descriptor.id), []);
      }
      if (mode === "manual-reference") {
        assert.throws(() => planner.plan({ ...startRequest, selectedStepKeys: ["search-records", "read-idocs", "package-worksheets"],
          stepOmissions: [{ step: "reference", facts: { worksheetRows: "July 6, rows 2 and 3" } }],
        }), /refuses this omission/);
      }
      const planned = planner.plan({ ...startRequest, ...(stepOmissions === undefined ? {} : {
        stepOmissions, selectedStepKeys: descriptor.timeline.map(({ key }) => key).filter(key => !stepOmissions.some(({ step }) => step === key)),
      }) });
      const plan = h.database.authority.startPlans.get(planned.startPlanId); assert.ok(plan);
      assert.equal(plan.planned.length, 1); assert.deepEqual(plan.refused, []);
      const entry = plan.planned[0]; assert.ok(entry?.workbookReferences);
      if (manualOmission) assert.equal(entry.outputs, undefined);
      if (mode === "split" || mode === "split-blank" || mode === "complete") assert.equal(entry.workbookReferences.length, 2);
      const start = h.kernel.execute({ ...world.startCommand(plan), requestedAt: f.clock.now().toISOString() });
      const runId = singleAppliedRunId(start);
      return { entry, runId };
    };
    const { entry, runId: initialRunId } = startRun();
    let runId = initialRunId;
    const ports = testWorkerPorts(f.db, f.clock, { path: f.path, descriptor, poolIndex: 1 });
    const slot = f.db.authority.workerSlots.list(descriptor.id).find(slot => slot.poolIndex === 1); assert.ok(slot);
    const claimed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: slot.workerId });
    assert.equal(claimed.state, "applied"); if (claimed.state !== "applied") throw new Error("CRM fixture claim failed");
    let downloads = 0, capturedDigests: string[] = [];
    const sessions = sessionFactoryHarness({ crm: () => {
      const driver = createDeterministicCrmOnboardingDriver({ record: CrmReadOnboardingRecord.example, dates: CrmReadOnboardingDates.example,
        documents: CRM_DOCUMENT_RECORDS_FIXTURE.records.map((person, index) => ({ identity: person.identity, totalDocuments: 1,
          documents: [{ index: 0, fileName: "Signed Offer Letter.pdf", bytes: Buffer.from(`%PDF-1.7 worksheet person ${String(index + 1)}`) }] })),
      });
      return { ...driver, async findDocumentRecord(request: Parameters<typeof driver.findDocumentRecord>[0]) {
        assert.notEqual(mode, "manual-search", "manual records must replace the browser search");
        const captured = f.db.authority.runs.get(runId); assert.ok(captured); assert.equal(captured.lifecycle.state, "running");
        const reader = createRunWorkbookService({ database: f.db, clock: f.clock }), command = { typeId: ONBOARDING_ROSTER_TYPE_ID,
          keys: [mode === "complete" ? "two@example.test" : "one@example.test"] };
        const read = reader.read(captured, command);
        if (mode === "split") {
          assert.equal(read.sources.length, 2);
          assert.equal(read.referenceDigest, read.sources[0]?.referenceDigest);
          assert.notEqual(read.sources[0]?.referenceDigest, read.sources[1]?.referenceDigest);
          capturedDigests = read.sources.map(source => source.referenceDigest);
          assert.deepEqual(read.sources.map(source => decodeWorkbookReference(source.reference).snapshot.rows.flatMap(row => row.matches).map(match => match.values.firstName)), [["Legal"], ["Other"]]);
          assert.deepEqual(read.sources.map(source => decodeWorkbookReference(source.reference).snapshot.worksheets), [[{ sheetId: "csv", name: "Sheet 1" }], [{ sheetId: "csv", name: "Sheet 1" }]]);
        } else {
          assert.equal(read.reference.snapshot.version, library.read(libraryId).version);
          if (mode === "complete" || mode === "split-blank") {
            assert.deepEqual(read.sources.map(source => source.reference.snapshot.worksheets[0]?.name), ["July 6", "August 2"]);
            assert.deepEqual(read.sources.map(source => decodeWorkbookReference(source.reference).snapshot.rows[0]?.matches[0]?.values.firstName),
              mode === "split-blank" ? [null, "Legal"] : ["Second", "Second"]);
          }
        }
        for (const changed of [
          { ...captured, claimGeneration: Number(captured.claimGeneration) + 1 },
          { ...captured, envelope: { ...captured.envelope, traceId: "cd-000001-9999" } },
          { ...captured, input: { ...captured.input, workbookReferences: [] } },
        ]) assert.throws(() => reader.read(RunRecordSchema.parse(changed), command), error => error instanceof WorkbookLibraryError && error.code === "WORKBOOK_INVALID");
        return driver.findDocumentRecord(request);
      }, async readIdocs(request: Parameters<typeof driver.readIdocs>[0]) {
        downloads++;
        if (mode === "manual-search") assert.equal(request.recordId, downloads === 1 ? "one" : "two");
        if (mode === "download-failed" || mode === "retry-download" && downloads === 2) throw new Error("fixture download failed");
        if (mode === "cancelled") { controller.abort(new Error("fixture cancellation")); throw controller.signal.reason; }
        return driver.readIdocs(request);
      } };
    } });
    const artifacts = createContentAddressedArtifactWriter({ admission: f.profile.admission }); await artifacts.ready;
    const scheduler = new ManualScheduler(f.clock, 0);
    resources = createRunResourcesFactory({ admission: f.profile.admission, database: f.db, authority: f.db.authority, artifacts, clock: f.clock,
      ids: { uuid: randomUUID }, isolation: rebuildRuntimeIsolation, scheduler, environment: {}, sessionFactory: sessions.factory,
      protectedSecrets: { read: () => { throw new Error("CRM fixture must not read credentials"); } },
      assertProfileOwner: () => { throw new Error("synthetic session owns no live browser profile"); },
      assertBrowserRoot: root => assert.equal(root, f.snapshot.config.paths.browserProfileRoot),
      duoCeremony: duoCeremonyGatesOver(f.db, f.clock, scheduler),
      ocr: { capability: "ocr.extract", policy: { kind: "chatgpt-subscription-only", timeoutMs: f.snapshot.config.timeouts.taskMs }, async invoke() { throw new Error("CRM must not call OCR"); } },
      nominatim: { capability: "geocode.nominatim", async invoke() { throw new Error("CRM must not geocode"); }, async stop() {} },
    });
    const selected = resources.forRun(claimed.run);
    manager = new WorkerSessionManager({ workerId: WorkerIdSchema.parse(slot.workerId), workflowId: WorkflowIdSchema.parse(descriptor.id), stores: taskStoreRegistry,
      factory: selected.sessionFactory, clock: f.clock, scheduler, acquireDeadlineMs: selected.sessionAcquireMs, duoCeremony: selected.duoCeremony,
      browserScreenshotCapture: { capture: async context => assert.equal(context.screenshot.state, "available") } });
    manager.bindRunConfigFingerprint(claimed.run.envelope.configFingerprint, selected.defaultBrowserMode, { runId, descriptorFingerprint: descriptor.contractFingerprint });
    const execution = { descriptor, lifecycle: testRunLifecycle(f.db, f.clock), stores: taskStoreRegistry, authority: f.db, sessions: manager,
      emitter: createTimelineEmitter({ repository: f.db.authority.timelineEvents, clock: f.clock }), clock: f.clock, ids: sequentialIdFactory("e"), scheduler, taskDeadlineMs: 60000, log: recordingLogger().log,
      providers: selected.providers, artifacts, artifactProjector: composeWorkerArtifactProjector({ admission: f.profile.admission, database: f.db, artifacts, clock: f.clock }) },
      context = { run: claimed.run, claim: { workerId: slot.workerId, claimGeneration: claimed.run.claimGeneration }, signal: controller.signal };
    let result = await executeClaimedRun(execution, context);

    const activeManager = manager, activeResources = resources;
    const resumeRun = async (verifyRunId: boolean) => {
      activeManager.releaseRunConfigFingerprint();
      const resumed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: slot.workerId });
      assert.equal(resumed.state, "applied"); if (resumed.state !== "applied") throw new Error("resolved batch was not claimable");
      if (verifyRunId) assert.equal(resumed.run.envelope.runId, runId);
      const resumedResources = activeResources.forRun(resumed.run);
      activeManager.bindRunConfigFingerprint(resumed.run.envelope.configFingerprint, resumedResources.defaultBrowserMode, { runId, descriptorFingerprint: descriptor.contractFingerprint });
      result = await executeClaimedRun({ ...execution, providers: resumedResources.providers }, { ...context, run: resumed.run,
        claim: { workerId: slot.workerId, claimGeneration: resumed.run.claimGeneration } });
    };
    const assertManualOmission = () => {
      const failures = f.db.authority.failures.listByRun(runId);
      assert.equal(result.state, "done", JSON.stringify(failures.map(failure => failure.summary)));
      const run = f.db.authority.runs.get(runId), terminal = f.db.authority.runResults.get(runId);
      assert.ok(run && terminal);
      assert.deepEqual(terminal.result.value, { state: "omitted", step: "package-worksheets" });
      const { receipt } = deriveRunEvidenceReceipt({ descriptor, run, result: terminal,
        checkpoints: f.db.authority.runCheckpoints.listByItem(descriptor.id, entry.itemId),
        gateResults: f.db.authority.gateResults.listByRun(runId) });
      assert.deepEqual(receipt.output.map(({ field, state }) => [field, state]), [["state", "satisfied"], ["step", "satisfied"]]);
      assert.deepEqual(f.db.authority.writeIntents.listByRun(runId), []);
      assert.equal(f.db.authority.runCheckpoints.latest(descriptor.id, entry.itemId, "worksheet-archives"), undefined);
      assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${runId}`), undefined);
      assert.deepEqual(f.db.authority.artifactOutbox.listPending(), []);
      assert.equal(existsSync(join(f.snapshot.config.paths.onboardingDocsDir, runId, "July 6", "July 6.zip")), false);
      assert.equal(downloads, mode === "manual-package" ? 2 : 0);
      if (mode === "manual-reference") {
        assert.equal(f.db.authority.runCheckpoints.latest(descriptor.id, entry.itemId, "workbook-reference"), undefined);
        assert.deepEqual(f.db.authority.gateResults.listByRun(runId), []);
      }
      const reader = testRunService(f.db, f.clock), descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
      assert.ok(files);
      const timeline = { ...f.db.authority.timelineEvents, ...files.reader };
      const projection = createOperatorProjection({ database: f.db, reader, descriptors, stateRoot: f.root, timeline, clock: f.clock,
        appVersion: "fixture", descriptorSetHash: descriptor.contractFingerprint, ledger: createTransactionHistory(f.db.authority) });
      projection.ingestFromTimeline();
      const deps = createOperatorRunDetail({ database: f.db, runReader: reader, projection, timeline, stateRoot: f.root });
      const logs = buildRunSection(deps, runId, "logs"); assert.equal(logs.section, "logs");
      const view = projectRunLogs({ detail: buildRunDetail(deps, runId), logs: logs.payload, sections: [], unavailableEvidence: [] },
        { artifactUrl: id => `/artifact/${id}` });
      const packageLog = view.steps.find(step => step.title === "Package worksheet archives");
      assert.ok(packageLog?.entries.some(log => log.kind === "note" && log.message === "Skipped · Done outside Relay"));
    };
    const resolveBlankRow = () => {
      assert.equal(result.state, "parked-gate"); assert.equal(downloads, 0);
      const parked = f.db.authority.runs.get(runId);
      assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "document-row-choice");
      const choice = buildRunWorkbookSection(f.db.authority, parked).referenceChoices?.[0]; assert.ok(choice?.resolution.state === "available");
      const { candidates, target } = choice.resolution;
      assert.deepEqual(candidates.map(candidate => [candidate.sheetId, candidate.values.find(cell => cell.fieldId === "firstName")?.value]),
        [["july", null], ["august", "Legal"]]);
      const [blank, valid] = candidates; assert.ok(blank && valid);
      const pick = (candidate: typeof valid) => CommandRequestSchema.parse({ commandId: world.nextCommandId(), family: "run",
        type: "resolve-workbook-reference-row", source: "run-detail", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
        target, payload: { sheetId: candidate.sheetId, rowId: candidate.rowId,
          referenceDigest: candidate.referenceDigest, workbookVersion: candidate.workbookVersion } });
      const refused = h.kernel.execute(pick(blank));
      assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
      assert.match(refused.message, /name cells are invalid/u);
      const stillParked = f.db.authority.runs.get(runId);
      assert.deepEqual(stillParked?.lifecycle, parked.lifecycle);
      assert.equal(stillParked?.version, parked.version);
      assert.equal(f.db.authority.gateResults.get(`${runId}:document-row-choice`), undefined);
      assert.equal(h.kernel.execute(pick(valid)).state, "applied");
      const queued = f.db.authority.runs.get(runId); assert.ok(queued?.lifecycle.state === "queued");
      const gate = f.db.authority.gateResults.get(`${runId}:document-row-choice`); assert.ok(gate);
      const chosen = CrmDocumentRowChoiceSchema.parse(gate.result.value).people[0]?.resolution;
      assert.ok(chosen?.state === "resolved"); assert.equal(chosen.selected.row.names.legalName.firstName, "Legal");
      assert.equal(chosen.selected.row.worksheetId, "august");
    };
    const resolveSplitWorkbooks = async () => {
      assert.equal(result.state, "parked-gate"); assert.equal(downloads, 0);
      const parked = f.db.authority.runs.get(runId); assert.ok(parked);
      const checkpoint = f.db.authority.runCheckpoints.latest(descriptor.id, entry.itemId, "document-rows"); assert.ok(checkpoint);
      const rows = ReadCrmDocumentRows.output.parse(checkpoint.output.value);
      assert.deepEqual(rows.sourceDigests, capturedDigests);
      assert.notEqual(rows.referenceDigest, capturedDigests[0]);
      const [shared, covered] = rows.people; assert.ok(shared && covered);
      assert.equal(shared.resolution.state, "resolve-required"); assert.equal(covered.resolution.state, "resolved");
      if (shared.resolution.state !== "resolve-required" || covered.resolution.state !== "resolved") throw new Error("split resolution changed");
      assert.deepEqual(shared.resolution.candidates.map(candidate => [candidate.referenceDigest, candidate.row.worksheetId, candidate.row.rowId, candidate.row.referenceDigest, candidate.row.names.legalName.firstName]), [
        [capturedDigests[0], "csv", "row-2", capturedDigests[0], "Legal"], [capturedDigests[1], "csv", "row-1", capturedDigests[1], "Other"],
      ]);
      assert.equal(covered.resolution.selected.referenceDigest, capturedDigests[0]);
      assert.equal(covered.resolution.selected.row.referenceDigest, capturedDigests[0]);
      assert.equal(covered.resolution.selected.row.worksheetId, "csv");
      assert.equal(covered.resolution.selected.row.rowId, "row-1");
      assert.equal(covered.resolution.selected.row.names.legalName.firstName, "Second");
      const choices = buildRunWorkbookSection(f.db.authority, parked).referenceChoices; assert.equal(choices?.length, 1); assert.ok(choices);
      const choice = choices[0]; assert.ok(choice?.resolution.state === "available");
      const other = choice.resolution.candidates.find(candidate => candidate.values.some(cell => cell.fieldId === "firstName" && cell.value === "Other"));
      assert.ok(other?.referenceDigest !== undefined && other.workbookVersion !== undefined);
      assert.notEqual(other.referenceDigest, choice.referenceDigest);
      const omitted = CommandRequestSchema.parse({ commandId: world.nextCommandId(), family: "run", type: "resolve-workbook-reference-row",
        source: "run-detail", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: choice.resolution.target,
        payload: { sheetId: other.sheetId, rowId: other.rowId } });
      assert.equal(h.kernel.execute(omitted).state, "rejected");
      assert.equal(h.kernel.execute({ ...omitted, commandId: world.nextCommandId(), payload: { sheetId: other.sheetId, rowId: other.rowId,
        referenceDigest: other.referenceDigest, workbookVersion: other.workbookVersion } }).state, "applied");
      const queued = f.db.authority.runs.get(runId); assert.ok(queued?.lifecycle.state === "queued");
      const resolved = buildRunWorkbookSection(f.db.authority, queued).referenceChoices?.[0]; assert.ok(resolved?.resolution.state === "resolved");
      const event = f.db.authority.timelineEvents.get(resolved.native.eventId); assert.ok(event?.payload.kind === "workbook-reference-row-selected");
      assert.equal(event.payload.referenceDigest, other.referenceDigest);
      assert.equal(resolved.referenceDigest, capturedDigests[0]);
      assert.equal(resolved.resolution.selected.referenceDigest, other.referenceDigest);
      assert.equal(other.sheetId, "csv"); assert.equal(other.rowId, "row-1");
      await resumeRun(false);
      await assertSplitArchives();
    };
    const assertSplitArchives = async () => {
      const failures = f.db.authority.failures.listByRun(runId);
      assert.equal(result.state, "done", JSON.stringify(failures.map(failure => failure.summary)));
      const terminal = f.db.authority.runResults.get(runId);
      assert.ok(terminal);
      const output = ReadCrmWorksheetArchives.output.parse(terminal.result.value);
      assert.deepEqual([output.worksheetCount, output.personCount, output.documentCount], [2, 2, 2]);
      assert.deepEqual(output.worksheets.map(sheet => [sheet.referenceDigest, sheet.worksheetId, sheet.worksheetName, sheet.people.map(person => person.rowId)]), [
        [capturedDigests[1], "csv", "Sheet 1", ["row-1"]],
        [capturedDigests[0], "csv", "Sheet 1", ["row-1"]],
      ]);
      assert.deepEqual(output.collection.files, output.worksheets.map(({ relativePath, artifact }) => ({ relativePath, artifact })));
      assert.equal(output.collection.artifact.mediaType, ARTIFACT_COLLECTION_MEDIA_TYPE);
      const manifestBytes = await buffer(await artifacts.open(output.collection.artifact));
      assert.equal(manifestBytes.toString("utf8"), canonicalJsonStringify({ files: output.collection.files }));
      assert.deepEqual(output.worksheets.map(sheet => sheet.relativePath), [
        `${capturedDigests[1]}/Sheet 1/Sheet 1.zip`, `${capturedDigests[0]}/Sheet 1/Sheet 1.zip`,
      ]);
      for (const [index, sheet] of output.worksheets.entries()) {
        const archiveBytes = readFileSync(join(f.snapshot.config.paths.onboardingDocsDir, runId, sheet.relativePath));
        assert.equal(archiveBytes.byteLength, sheet.artifact.bytes);
        const zip = await JSZip.loadAsync(archiveBytes);
        const folder = index === 0 ? "Fixture, Other EID" : "Fixture, Second EID";
        const pdf = `${folder}/Signed Offer Letter.pdf`;
        assert.deepEqual(Object.keys(zip.files), [pdf]);
        const document = zip.file(pdf); assert.ok(document);
        assert.deepEqual(await document.async("nodebuffer"), Buffer.from(`%PDF-1.7 worksheet person ${index === 0 ? "1" : "2"}`));
      }
      assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${runId}`)?.state, "ready");
      assert.equal(downloads, 2);
      assert.deepEqual(f.db.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    };
    const resolveAmbiguousRows = () => {
      assert.equal(result.state, "parked-gate"); assert.equal(downloads, 0);
      const parked = f.db.authority.runs.get(runId); assert.ok(parked);
      const choices = buildRunWorkbookSection(f.db.authority, parked).referenceChoices; assert.equal(choices?.length, 2); assert.ok(choices);
      choices.forEach(choice => {
        const table = choice.resolution.state === "available" ? choice.resolution.decision?.options[0]?.input : undefined;
        assert.ok(table?.kind === "candidate" && table.table.typed?.label === "Enter row number" && table.table.rows.every(row => row.rowNumber !== undefined), "each ambiguous pick serves a typed row number");
      });
      assertMismatchedRunRefusesRowChoices({ database: h.database, kernel: h.kernel, clock: f.clock }, descriptor, parked);
      const checkpoint = f.db.authority.runCheckpoints.latest(descriptor.id, entry.itemId, "document-rows"); assert.ok(checkpoint);
      const rows = ReadCrmDocumentRows.output.parse(checkpoint.output.value);
      const attempted = CrmDocumentRowChoiceSchema.parse({ ...rows, decision: "selected", state: "resolved", people: rows.people.map(person => {
        assert.equal(person.resolution.state, "resolve-required"); if (person.resolution.state !== "resolve-required") throw new Error("fixture must be ambiguous");
        const candidate = person.resolution.candidates[0]; assert.ok(candidate); return { ...person, resolution: { state: "resolved", selected: candidate } };
      }) });
      assert.equal(h.kernel.execute({ commandId: world.nextCommandId(), family: "gate", type: "resolve-gate", source: "dashboard", requestedBy: "local-operator",
        requestedAt: f.clock.now().toISOString(), target: { runId, expectedVersion: parked.version, gateId: "document-row-choice" },
        payload: { result: { schemaHash: deriveSchemaHash(CrmDocumentRowChoiceSchema, "output"), value: attempted } } }).state, "rejected");
      const commandFor = (choice: (typeof choices)[number]) => {
        assert.ok(choice.resolution.state === "available");
        const candidate = choice.resolution.candidates[0]; assert.ok(candidate);
        return CommandRequestSchema.parse({ commandId: world.nextCommandId(), family: "run", type: "resolve-workbook-reference-row",
          source: "run-detail", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: choice.resolution.target,
          payload: { sheetId: candidate.sheetId, rowId: candidate.rowId } });
      };
      if (mode === "stale-choice") {
        const command = commandFor(choices[0]);
        const current = library.read(libraryId);
        library.save(libraryId, current.version, { ...current.workbook, name: "Changed roster" });
        assert.deepEqual(buildRunWorkbookSection(f.db.authority, parked).referenceChoices?.map(choice => choice.resolution.state), ["unavailable", "unavailable"]);
        assert.equal(h.kernel.execute(command).state, "rejected");
        assert.equal(f.db.authority.gateResults.get(`${runId}:document-row-choice`), undefined);
        assert.equal(f.db.authority.runs.get(runId)?.lifecycle.state, "parked-gate");
        return;
      }
      for (const [index, choice] of choices.entries()) {
        assert.equal(choice.resolution.state, "available"); if (choice.resolution.state !== "available") throw new Error("row choice unavailable");
        const candidate = choice.resolution.candidates[0]; assert.ok(candidate);
        const command = commandFor(choice);
        assert.equal(h.kernel.execute({ ...command, commandId: world.nextCommandId(), payload: { sheetId: "foreign", rowId: candidate.rowId } }).state, "rejected");
        assert.equal(h.kernel.execute({ ...command, commandId: world.nextCommandId(), target: { ...choice.resolution.target, expectedVersion: parked.version - 1 } }).state, "rejected");
        assert.equal(h.kernel.execute({ ...command, commandId: world.nextCommandId(), target: { ...choice.resolution.target, referenceDigest: "b".repeat(64) } }).state, "rejected");
        assert.equal(h.kernel.execute(command).state, "applied");
        const current = f.db.authority.runs.get(runId); assert.ok(current);
        if (index === 0) {
          assert.equal(current.lifecycle.state, "parked-gate"); assert.equal(current.version, parked.version);
          assert.equal(f.db.authority.gateResults.get(`${runId}:document-row-choice`), undefined);
          assert.deepEqual(buildRunWorkbookSection(f.db.authority, current).referenceChoices?.map(choice => choice.resolution.state), ["resolved", "available"]);
          const before = f.db.authority.timelineEvents.highWaterMark(); h.kernel.execute(command);
          assert.equal(f.db.authority.timelineEvents.highWaterMark(), before);
        } else {
          assert.equal(current.lifecycle.state, "queued"); assert.ok(authenticateWorkbookReferenceExecution(f.db.authority, current));
          assert.deepEqual(buildRunWorkbookSection(f.db.authority, current).referenceChoices?.map(choice => choice.resolution.state), ["resolved", "resolved"]);
          const gate = f.db.authority.gateResults.get(`${runId}:document-row-choice`); assert.ok(gate);
          const value = CrmDocumentRowChoiceSchema.parse(gate.result.value), altered = structuredClone(value);
          const first = altered.people[0]?.resolution; assert.ok(first?.state === "resolved"); first.selected.row.names.legalName.firstName = "Invented";
          const changed = { ...gate, result: { ...gate.result, value: altered } };
          assert.throws(() => authenticateWorkbookReferenceChoice(f.db.authority, current,
            { ...changed, checkpointFingerprint: FingerprintSchema.parse(deriveGateResultCheckpointFingerprint(changed.result)) }));
          const repositories = f.db.authority;
          assert.throws(() => authenticateWorkbookReferenceExecution({ ...repositories,
            commandAudits: { ...repositories.commandAudits, findByCommand: () => undefined } }, current));
        }
      }
    };
    const assertCompletion = async () => {
      const failures = f.db.authority.failures.listByRun(runId);
      if (mode === "complete" || mode === "ambiguous" || mode === "manual-search" || mode === "split-blank") {
        assert.equal(result.state, "done", JSON.stringify(failures.map(failure => failure.summary)));
        const terminal = f.db.authority.runResults.get(runId); assert.ok(terminal);
        if (descriptor.id === "crm-doc-download-reference") {
          assert.equal(CrmDocumentRowsSchema.parse(terminal.result.value).state, "resolved");
          assert.equal(downloads, 0); assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${runId}`), undefined);
          assert.deepEqual(f.db.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
          return;
        }
        await assertArchive(terminal);
      } else {
        assert.notEqual(result.state, "done");
        const retained = f.db.authority.runResults.get(runId);
        if (retained !== undefined) assert.equal(ReadCrmWorksheetArchives.output.safeParse(retained.result.value).success, false);
        assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${runId}`), undefined);
        assert.equal(existsSync(join(f.snapshot.config.paths.onboardingDocsDir, runId, "July 6", "July 6.zip")), false);
        if (mode === "missing") { assert.equal(result.state, "parked-gate"); assert.equal(downloads, 0); }
        if (mode === "download-failed" || mode === "retry-download") assert.equal(failures[0]?.code, "CRM_DOCUMENT_DOWNLOAD_FAILED");
        if (mode === "cancelled") { assert.equal(downloads, 1); assert.equal(result.state, "abandoned"); if (result.state === "abandoned") assert.equal(result.reason, "fixture cancellation"); }
      }
      assert.deepEqual(f.db.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    };
    const assertArchive = async (terminal: NonNullable<ReturnType<typeof f.db.authority.runResults.get>>) => {
      const output = ReadCrmWorksheetArchives.output.parse(terminal.result.value);
      assert.deepEqual([output.worksheetCount, output.personCount, output.documentCount], [1, 2, 2]);
      const worksheetName = mode === "split-blank" ? "August 2" : "July 6";
      const relativePath = `${worksheetName}/${worksheetName}.zip`;
      assert.deepEqual(output.collection.files.map(file => file.relativePath), [relativePath]);
      assert.equal(output.worksheets.length, 1);
      const sheet = output.worksheets[0]; assert.ok(sheet);
      assert.equal(sheet.relativePath, relativePath);
      assert.equal(sheet.worksheetId, mode === "split-blank" ? "august" : "july");
      assert.equal(sheet.worksheetName, worksheetName);
      if (mode === "split-blank") assert.deepEqual(sheet.people.map(person => person.rowId), ["row-0", "row-1"]);
      assert.deepEqual(sheet.people.map(person => ({ identity: person.identity, folderName: person.folderName, documentCount: person.documentCount })),
        CRM_DOCUMENT_RECORDS_FIXTURE.records.map((person, index) => ({ identity: person.identity,
          folderName: `Fixture, ${index === 0 ? "Legal" : "Second"} EID`, documentCount: 1 })));
      const archiveBytes = readFileSync(join(f.snapshot.config.paths.onboardingDocsDir, runId, sheet.relativePath));
      assert.equal(archiveBytes.byteLength, sheet.artifact.bytes);
      const zip = await JSZip.loadAsync(archiveBytes);
      const names = ["Fixture, Legal EID/Signed Offer Letter.pdf", "Fixture, Second EID/Signed Offer Letter.pdf"];
      assert.deepEqual(Object.keys(zip.files), names);
      for (const [index, name] of names.entries()) {
        const document = zip.file(name); assert.ok(document);
        const bytes = await document.async("nodebuffer");
        assert.deepEqual(bytes, Buffer.from(`%PDF-1.7 worksheet person ${String(index + 1)}`));
      }
      const otherWorksheet = mode === "split-blank" ? "July 6" : "August 2";
      assert.equal(existsSync(join(f.snapshot.config.paths.onboardingDocsDir, runId, otherWorksheet, `${otherWorksheet}.zip`)), false);
      for (const nodeId of ["document-records", "workbook-reference", "document-rows", "document-pdfs", "worksheet-archives"]) {
        const checkpoint = f.db.authority.runCheckpoints.latest(descriptor.id, entry.itemId, nodeId); assert.ok(checkpoint);
        assert.equal(checkpoint.runId, runId); assert.ok(checkpoint.provenance.length > 0);
        if (mode === "manual-search" && nodeId === "document-records") {
          assert.equal(checkpoint.assertion?.step, "search-records");
          assert.deepEqual(checkpoint.output.value, CRM_DOCUMENT_RECORDS_FIXTURE);
        }
      }
      assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${runId}`)?.state, "ready");
      assert.equal(f.db.authority.artifactOutbox.listPending().length, 0); assert.equal(downloads, 2);
      if (mode === "manual-search") {
        const run = f.db.authority.runs.get(runId); assert.ok(run);
        const { receipt } = deriveRunEvidenceReceipt({ descriptor, run, result: terminal,
          checkpoints: f.db.authority.runCheckpoints.listByItem(descriptor.id, entry.itemId),
          gateResults: f.db.authority.gateResults.listByRun(runId) });
        assert.ok(receipt.observations.some(({ source }) => source.kind === "operator-assertion" && source.step === "search-records"));
      }
      inspect?.({ f, runId, itemId: entry.itemId });
    };
    const retryDownload = async () => {
      assert.equal(downloads, 2);
      const failed = f.db.authority.runs.get(runId);
      assert.ok(failed?.lifecycle.state === "terminal");
      const command = CommandRequestSchema.parse({ commandId: world.nextCommandId(), requestedAt: f.clock.now().toISOString(),
        requestedBy: "local-operator", source: "run-detail", family: "run", type: "retry", target: { runId, expectedVersion: failed.version } });
      const applied = h.kernel.execute(command);
      assert.equal(applied.state, "applied");
      const successor = f.db.authority.runs.listByWorkflow(descriptor.id).find(candidate => candidate.envelope.retryOf === runId);
      assert.ok(successor);
      assert.deepEqual(successor.input.workbookReferences, failed.input.workbookReferences);
      assert.equal(successor.envelope.continuation, undefined);
      assert.equal(h.kernel.execute(command).state, "already-applied");
      runId = successor.envelope.runId;
      await resumeRun(true);
      assert.equal(result.state, "done");
      const terminal = f.db.authority.runResults.get(runId);
      assert.ok(terminal);
      const output = ReadCrmWorksheetArchives.output.parse(terminal.result.value);
      assert.deepEqual([output.worksheetCount, output.personCount, output.documentCount], [1, 2, 2]);
      const archive = await JSZip.loadAsync(readFileSync(join(f.snapshot.config.paths.onboardingDocsDir, runId, "July 6", "July 6.zip")));
      assert.deepEqual(Object.keys(archive.files), ["Fixture, Legal EID/Signed Offer Letter.pdf", "Fixture, Second EID/Signed Offer Letter.pdf"]);
      for (const [index, name] of Object.keys(archive.files).entries()) {
        const document = archive.file(name);
        assert.ok(document);
        assert.deepEqual(await document.async("nodebuffer"), Buffer.from(`%PDF-1.7 worksheet person ${String(index + 1)}`));
      }
      for (const nodeId of ["workbook-reference", "document-rows"]) assert.equal(f.db.authority.runCheckpoints.latest(descriptor.id, entry.itemId, nodeId)?.runId, runId);
      assert.equal(f.db.authority.artifactOutbox.listPending().length, 0);
      assert.equal(downloads, 4);
      assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${initialRunId}`), undefined);
      assert.equal(f.db.authority.generatedArtifacts.get(`sink:documents-file-${runId}`)?.state, "ready");
      assert.deepEqual(f.db.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    };
    const finishRun = async () => {
      if (manualOmission) return assertManualOmission();
      if (mode === "split-blank") resolveBlankRow();
      if (mode === "split") {
        await resolveSplitWorkbooks();
        return;
      }
      if (ambiguous) {
        resolveAmbiguousRows();
        if (mode === "stale-choice") return;
      }
      if (mode === "ambiguous" || mode === "split-blank") await resumeRun(true);
      await assertCompletion();
      if (mode === "retry-download") await retryDownload();
    };
    await finishRun();
  } finally { await manager?.closeAll("worker-stop"); await resources?.stop(); for (const database of world.openDatabases.splice(0)) database.close(); await f.dispose(); }
}

it("crm-doc-download/worksheet-archives — reads two selected sheets, collapses agreeing rows and puts both PDFs in one worksheet ZIP", () => runCrm("complete"));
it("retains multiple operator row choices and resumes the same batch to publish both exact PDFs in one worksheet archive", () => runCrm("ambiguous"));
it("refuses a displayed worksheet choice after the spreadsheet revision changes", () => runCrm("stale-choice"));
it("reads two General CSVs that share csv/row-1, records the chosen source, and publishes both archives", () => runCrm("split"));
it("keeps the gate open after a blank first-sheet name and publishes the second worksheet archive", () => runCrm("split-blank"));
it("publishes nothing and logs Done outside Relay when worksheet packaging is off", () => runCrm("manual-package"));
it("uses operator-entered CRM records for the workbook lookup and downloads", () => runCrm("manual-search"));
it("requires dependent omissions when worksheet row resolution is entered by hand", () => runCrm("manual-reference"));
it.each(["missing", "download-failed", "cancelled"] as const)("publishes no collection for %s", mode => runCrm(mode));

it("retries a partially downloaded batch against its captured roster and publishes one complete successor archive", () => runCrm("retry-download"));
it("authenticates batch choices in the retained reference step proof", () => {
  const proof = STEP_PROOF_MODULES.find(module => module.descriptor.id === "crm-doc-download-reference"); assert.ok(proof);
  return runCrm("ambiguous", proof.descriptor);
});

it("cites the document-rows verification, not an input fact, for the not-taken row-choice gate", () => runCrm("complete", crmDocDownloadModule.descriptor, ({ f, runId, itemId }) => {
  const descriptor = crmDocDownloadModule.descriptor;
  const run = f.db.authority.runs.get(runId); assert.ok(run?.lifecycle.state === "terminal");
  const result = f.db.authority.runResults.get(runId); assert.ok(result);
  const receipt = deriveRunEvidenceReceipt({ descriptor, run, result, checkpoints: f.db.authority.runCheckpoints.listByItem(descriptor.id, itemId),
    writes: [], gateResults: f.db.authority.gateResults.listByRun(runId) }).receipt;
  const decision = receipt.decisions.find(value => value.id === deriveEvidenceEntryId(receipt.receiptId, "decision", "not-run.document-row-choice"));
  assert.ok(decision?.kind === "branch" && decision.outcome === "not-taken");
  const verification = deriveEvidenceEntryId(receipt.receiptId, "verification", "node.document-rows");
  assert.deepEqual(decision.evidence, [`observation:${verification}`]);
  assert.ok(receipt.verification.some(entry => entry.id === verification));
  assert.ok(!decision.evidence.some(reference => receipt.input.some(fact => reference === `observation:${fact.id}`)));
}));
