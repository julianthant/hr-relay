import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { i9CheckWorkflow } from "../../../../src/workflows/i9-check/workflow.js";
import { i9CheckStartWorkflow } from "../../../../src/workflows/i9-check-start/workflow.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { i9CheckModule, i9CheckStartModule, i9LookupModule, ocrModule, ocrPageModule, personLookupModule } from "../registered-workflows.js";
import { createDeterministicI9Driver } from "../../../../src/backend/systems/i9/driver/fake.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CHILD_ONLY_WORKFLOW_MODULES, SERVER_REGISTRY } from "../../../../src/backend/app/registries/workflow-registry.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { composeWorkerArtifactProjector } from "../../../../src/backend/app/composition/worker/artifact-output.js";
import { createOcrReviewAdapter } from "../../../../src/backend/processing/providers/ocr-review-adapter.js";
import { createApprovedOcrRecordReader } from "../../../../src/backend/runs/lifecycle/approved-ocr-records.js";
import { createWorkbookLibraryAdapter } from "../../../../src/backend/processing/providers/workbook-library-adapter.js";
import { createOcrCheckpointPublication } from "../../../../src/backend/runs/lifecycle/ocr-checkpoint-publication.js";
import { createOcrSourceService } from "../../../../src/backend/runs/commands/ocr-source-service.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { ExtractPdfPages, type ExtractPdfPagesOutputSchema } from "../../../../src/models/processing/extraction/extract-pdf-pages.js";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { WorkbookReferenceReadRequestSchema } from "../../../../src/models/processing/workbooks/read-reference.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { I9CheckStartInput, I9_CHECK_REFERENCE } from "../../../../src/models/workflows/i9-check/start.js";
import { REFERENCE_CHECK_ID, ReadReferenceFieldsRequestSchema } from "../../../../src/models/processing/workbooks/reference-fields.js";
import { OcrApprovedSnapshotSchema, ocrReviewDigest, ocrSnapshotDigest } from "../../../../src/models/ocr/review.js";
import { ocrRecordSourcePages } from "../../../../src/models/ocr/review-record.js";
import { answersFingerprint } from "../../../../src/models/ocr/extraction.js";
import { OcrApprovalReferenceSchema } from "../../../../src/models/workflows/ocr/result.js";
import { buildOcrSourceManifest, ocrPageInputs } from "../../../../src/models/workflows/ocr/source-manifest.js";
import { bindManualOcrPageReading } from "../../../../src/models/workflows/ocr/page-accounting.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineServiceStore, defineTaskStoreRegistry, type RegisteredTaskStore } from "../../../../src/workflow-kit/task-registry.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import { createRunExecutorTestWorld } from "./run-executor-world.js";
import { boundProfileAdmission } from "../synthetic-database-admission.js";
import { sessionFactoryHarness, healthyCrmDriver } from "../phase1f-executor-harness.js";
import type { UcpathPersonOrgDriver } from "../../../../src/models/ui/ucpath-person-org.js";
import type { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { i9Candidate, i9Search } from "../../fixtures/i9-check.js";
import { i9PageSubmission, type I9FixturePage } from "../../fixtures/i9-check-start.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { PREFERENCES_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import type { z } from "zod";

type StartOptions = Readonly<{ failOnce?: boolean; missAt?: 1 | 2;
  personDescriptor?: () => typeof i9CheckModule.descriptor; missingRoster?: boolean; wrongEmployee?: boolean; failSigner?: boolean; descriptor?: () => typeof i9CheckStartModule.descriptor;
  dryRun?: boolean; multiSheet?: true | "conflicting" | "two-conflicts" | "blank-pps-id"; nameSearch?: "none" | "multiple"; personMatch?: "none"; singlePdf?: boolean;
  selection?: Pick<Parameters<ReturnType<typeof canonicalChildExecution>["start"]>[2], "selectedStepKeys" | "stepOmissions">;
  checks?: readonly Readonly<{ name: string; sheet: string; fields: readonly string[]; rows: readonly (readonly string[])[] }>[] }>;

export function savedCheckDescriptors(state: string) {
  const invalid = state === "invalid new miss", retry = state === "retry" || state === "current retry";
  const freshMiss = state === "invalid resumed miss" || state === "invalid current miss";
  const currentPolicy = invalid || state === "current retry" || state === "invalid current miss", storedMiss = invalid || state === "saved miss";
  const startDefinition: typeof i9CheckStartWorkflow = { ...i9CheckStartWorkflow,
    steps: currentPolicy ? i9CheckStartWorkflow.steps : i9CheckStartWorkflow.steps.map(([group, entries]) =>
    [group, entries.map(entry => entry.kind === "delegate" && entry.id === "check-people"
      ? { ...entry, join: "all-settled", policy: { onChildFailed: "allow-partial", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } } : entry)]) };
  const original = compileWorkflow(startDefinition, currentPolicy ? i9CheckStartModule.descriptor : undefined);
  let person = i9CheckModule.descriptor;
  if (storedMiss) {
    const personDefinition: typeof i9CheckWorkflow = { ...i9CheckWorkflow, result: { ...i9CheckWorkflow.result, derive(scope: unknown) {
      const output = i9CheckWorkflow.result.derive(scope);
      return output.identity.status === "not-found" ? { ...output, row: { ...output.row, action: "Shred" as const } } : output;
    } } };
    person = compileWorkflow(personDefinition).descriptor;
  }
  bindWorkflowDelegationTargets([original.descriptor, person, ...[ocrModule, ocrPageModule, i9LookupModule, personLookupModule].map(module => module.descriptor)]);
  return { original: original.descriptor, person, invalid, retry, freshMiss, currentPolicy, storedMiss };
}

function syntheticExtraction() {
  const pages = new Map<string, z.output<typeof ExtractPdfPagesOutputSchema>>();
  const renderer = defineTask(ExtractPdfPages, { sessions: [], async run({ input, ctx }) {
    const output = pages.get(input.document.id); assert.ok(output);
    ctx.recordData(Object.entries(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return output;
  } });
  const stores: readonly RegisteredTaskStore[] = [...taskStoreRegistry.stores.filter(store => store.namespace !== "extraction"), defineServiceStore("extraction", { renderer })];
  const tasks = stores.flatMap(store => Object.values(store.tasks));
  const registry = defineTaskStoreRegistry(stores, { scenarioIds: [...new Set(tasks.flatMap(task => task.contract.scenarios))], tasks: tasks.map(task => ({ id: task.contract.id, effect: task.contract.effect })) });
  return { pages, registry };
}

async function openI9(world: ReturnType<typeof createRunExecutorTestWorld>, options: StartOptions) {
  const publishCalls: string[] = [], fieldReads: { runId: string; key: string }[] = [], projections: (readonly string[])[] = [];
  const { pages, registry } = syntheticExtraction();
  const candidates = [
    { ...i9Candidate, emplId: EidSchema.parse("10000001"), name: "Example, Avery", startDate: "06/01/2020" },
    { ...i9Candidate, emplId: EidSchema.parse("10000002"), name: "Example, Blair", startDate: "06/01/2020" },
  ];
  const searches: string[] = [];
  const sessions = sessionFactoryHarness({ crm: () => healthyCrmDriver(), i9: () => ({
    ...createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: clock.now().toISOString() }),
    ...(options.failSigner ? { async readSection2Signer(): Promise<never> { throw new Error("Signer unavailable"); } } : {}),
  }), ucpath: (): UcpathPersonOrgDriver => ({ ...createDeterministicUcpathPersonOrgDriver(),
    async searchPersonOrg(input) {
      if (options.missAt !== undefined && input.kind === "by-name" && input.name === `Example, ${searches[options.missAt - 1]}`) return i9Search([]);
      const found = candidates.filter(candidate => input.kind === "by-name" ? candidate.name === input.name : candidate.emplId === input.emplId);
      if (input.kind !== "by-name" || options.nameSearch === undefined) return i9Search(found);
      return i9Search(options.nameSearch === "none" ? [] : found.flatMap(candidate => [
        candidate, { ...candidate, emplId: EidSchema.parse("10000009") },
      ]));
    },
    async searchPersonMatch(input) {
      searches.push(input.firstName);
      if (options.failOnce && input.firstName === "Blair" && searches.filter(name => name === "Blair").length === 1) throw new Error("UCPath unavailable");
      if (options.personMatch === "none" || searches.length === options.missAt) return { hits: [], confirmed: [], dropped: [] };
      const confirmed = candidates.filter(candidate => candidate.name === `${input.lastName}, ${input.firstName}`)
        .map(candidate => ({ emplId: options.wrongEmployee ? EidSchema.parse("10000002") : candidate.emplId, name: candidate.name }));
      return { hits: confirmed, confirmed, dropped: [] };
    },
  }) });
  const root = { ...i9CheckStartModule, descriptor: options.descriptor?.() ?? i9CheckStartModule.descriptor };
  const harness = await world.executorHarness({ descriptor: root.descriptor, stores: registry, sessions });
  const { database, path, clock } = harness.authority, admission = boundProfileAdmission(path);
  const settings = readSettings(database.authority), resolved = resolveConfigWithProvenance(settings.settings, hostConfigFacts({}), clock,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
  const snapshot = ConfigSnapshotRecordSchema.parse({ ...PREFERENCES_SNAPSHOT, configSnapshotId: randomUUID(), revision: settings.revision,
    fingerprint: resolved.fingerprint, config: resolved.config, provenance: resolved.provenance, capturedAt: clock.now().toISOString(), capturedBy: "local-operator" });
  database.authority.configSnapshots.insert(snapshot);
  database.authority.runtimeConfig.activate({ settingsRevision: settings.revision, settingsFingerprint: settings.settingsFingerprint,
    configSnapshotId: snapshot.configSnapshotId, configFingerprint: snapshot.fingerprint, activatedAt: snapshot.capturedAt });
  const artifacts = createContentAddressedArtifactWriter({ admission }); await artifacts.ready;
  const artifactReader = createServerVerifiedArtifactReader({ admission }); await artifactReader.ready;
  return { options, searches, publishCalls, fieldReads, projections, pages, candidates, root, harness, database, path, clock, admission, artifacts, artifactReader };
}

type OpenI9 = Awaited<ReturnType<typeof openI9>>;

function createRoster({ database, clock, candidates }: OpenI9, options: StartOptions) {
  const library = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const columns = [...I9_CHECK_REFERENCE.fields];
  const rosterSheet = (id: string, name: string, indices: readonly number[]) => ({ id, name, width: 4, hidden: [], headerRow: 1,
    columnBindings: columns.map((fieldId, index) => ({ id: `column-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: columns.map(value => ({ value })) }, ...indices.map(index => {
      const ppsId = id === "history" && options.multiSheet === "blank-pps-id" ? null
        : id === "archive" && (index === 0 || options.multiSheet === "two-conflicts") && typeof options.multiSheet === "string" ? "000067890" : "000012345";
      return { id: `person-${index}`, cells: [candidates[index].emplId, ppsId, "2024-01-01", "TER"].map(value => ({ value })) };
    })] });
  const saved = library.create({ name: "Action History", themes: [], hasFormulas: false, sheets: options.multiSheet !== undefined
    ? [rosterSheet("history", "Action History", options.multiSheet === "two-conflicts" ? [0, 1] : [0]), rosterSheet("archive", "Archive", [0, 1])]
    : [rosterSheet("history", "Action History", options.missingRoster ? [1] : [0, 1])] });
  database.authority.workbooks.putType({ id: I9_CHECK_REFERENCE.typeId, name: "Action History", keyFieldId: "eid", fields: columns, defaultWorkbookId: null });
  library.operatorOperation(saved.libraryId, "reference-type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: I9_CHECK_REFERENCE.typeId, sharePoint: null } });
  const referenceVersion = library.read(saved.libraryId).version;
  return { library, saved, referenceVersion };
}

function i9Execution({ options, database, clock, admission, artifacts, candidates, harness, path, projections, fieldReads, publishCalls }: OpenI9,
  { library }: ReturnType<typeof createRoster>) {
  const runWorkbooks = createRunWorkbookService({ database, clock }), readRefusals = new Set<string>();
  const projector = composeWorkerArtifactProjector({ admission, database, artifacts, clock });
  const resolve = (id: string) => id === "i9-check-start" && options.descriptor !== undefined ? options.descriptor()
    : id === "i9-check" && options.personDescriptor !== undefined ? options.personDescriptor()
    : (CHILD_ONLY_WORKFLOW_MODULES.find(module => module.descriptor.id === id) ?? SERVER_REGISTRY[id])?.descriptor;
  const canonical = canonicalChildExecution({ ...harness.deps, artifacts, taskNotes: createNoteTimelineWriter({ repository:
    database.authority.timelineEvents, clock }) }, database, path, { resolve, checkpointPublication: createOcrCheckpointPublication, options: { workbooks: library,
    resources: (reader, run) => ({ artifactProjector: { projectOutbox: (...args) => { projections.push(args[0]); return projector.projectOutbox(...args); } }, providers: { configSnapshots: database.authority.configSnapshots, idFactory: { next: randomUUID },
      adapters: { "ocr.review": createOcrReviewAdapter({ reader: createApprovedOcrRecordReader({ database, reader, run, resolveDescriptor: resolve, assertCurrent: () => admission.assertProfileRuntime() }), clock }),
        "workbooks.library": countPublishes(createWorkbookLibraryAdapter({ repository: database.authority.workbooks, runId: run.envelope.runId, clock,
          publicationSource: () => { const descriptor = resolve(run.envelope.workflow); assert.ok(descriptor);
            return { workflowId: descriptor.id, workflowLabel: descriptor.label, partitionDay: searchPartitionDay(new Date(run.envelope.enqueuedAt)) }; },
          references: { runId: run.envelope.runId, write: () => { throw new Error("I-9 fixture must not patch a reference"); },
            readFields: command => {
            fieldReads.push({ runId: run.envelope.runId, key: command.key });
            return runWorkbooks.readReferenceFields(run, command);
          }, read: request => {
            assert.equal(request.typeId, I9_CHECK_REFERENCE.typeId); assert.deepEqual(request.keys, candidates.map(candidate => candidate.emplId));
            for (const [name, captured] of [
              ["missing run", { ...run, envelope: { ...run.envelope, runId: randomUUID() } }],
              ["foreign claim", { ...run, claimGeneration: Number(run.claimGeneration) + 1 }],
              ["altered input", { ...run, input: { ...run.input, parsed: { ...run.input.parsed, value: {} } } }],
            ] as const) {
              assert.throws(() => runWorkbooks.read(RunRecordSchema.parse(captured), request), { code: "WORKBOOK_INVALID" }); readRefusals.add(name);
            }
            assert.throws(() => runWorkbooks.read(run, { ...request, typeId: "foreign" }), { code: "WORKBOOK_INVALID" }); readRefusals.add("foreign type");
            assert.equal(WorkbookReferenceReadRequestSchema.safeParse({ ...request, fields: [...I9_CHECK_REFERENCE.fields].toReversed() }).success, false);
            readRefusals.add("altered fields");
            return runWorkbooks.read(run, request);
          } } })),
      } } }),
  } });
  function countPublishes(adapter: ReturnType<typeof createWorkbookLibraryAdapter>) {
    return { ...adapter, invoke: (...args: Parameters<typeof adapter.invoke>) => {
      if (![WorkbookReferenceReadRequestSchema, ReadReferenceFieldsRequestSchema].some(schema => deriveSchemaHash(schema, "output") === args[0].payload.schemaHash)) publishCalls.push(args[0].capability);
      return adapter.invoke(...args);
    } };
  }
  return { canonical, readRefusals };
}

export function i9PersonPages(eid: string, firstName: string): readonly I9FixturePage[] {
  return [
    { eid, firstName, kind: "i9-section1", dob: "01/15/2000" },
    { eid, firstName, kind: "i9-section2", hireDate: "06/01/2020" },
  ];
}

async function startI9({ database, clock, artifacts, artifactReader, admission, candidates, pages, root }: OpenI9,
  { library, saved, referenceVersion }: ReturnType<typeof createRoster>,
  { canonical }: ReturnType<typeof i9Execution>, options: StartOptions) {
  const sources = createOcrSourceService({ database, reader: canonical.lifecycle, clock, artifacts, artifactReader, assertCurrent: () => admission.assertProfileRuntime() });
  const image = await artifacts.put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64"), { mediaType: "image/png" });
  const pagesByPerson = candidates.map((candidate, index) => i9PersonPages(candidate.emplId, index === 0 ? "Avery" : "Blair"));
  const documents = [], pagesByDocument = new Map<string, readonly I9FixturePage[]>();
  const packets = options.singlePdf === true ? [pagesByPerson.flat()] : pagesByPerson;
  for (const [index, facts] of packets.entries()) {
    const upload = await sources.upload({ actorId: "local-operator", fileName: `source-${index}.pdf`, mediaType: "application/pdf",
      bytes: new TextEncoder().encode(`%PDF-1.7\nSynthetic I-9 ${index}\n%%EOF`) });
    const rendered = { pageCount: facts.length, pages: facts.map((_, pageIndex) => ({ sourcePage: pageIndex + 1, image })) };
    pages.set(upload.artifact.id, rendered);
    pagesByDocument.set(upload.artifact.sha256, facts);
    const manifest = buildOcrSourceManifest(upload.artifact, rendered), readingId = randomUUID();
    const assertions = ocrPageInputs(manifest, readingId, "i9").map((page, pageIndex) => ({ sourcePage: page.sourcePage,
      extraction: bindManualOcrPageReading(page, "local-operator", { ...i9PageSubmission(page, facts[pageIndex]), source: { kind: "operator", actorId: "local-operator" } }).extraction }));
    documents.push({ document: upload.artifact, fileName: upload.fileName, readingId, reading: { kind: "manual" as const, actorId: "local-operator", assertions } });
  }
  const input = I9CheckStartInput.parse({ documents, asOf: "2026-11-01", reviewerName: "Example Reviewer" });
  const checks = (options.checks ?? []).map(check => {
    const extra = library.create({ name: check.name, themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: check.sheet, width: check.fields.length, hidden: [], headerRow: 1,
      columnBindings: check.fields.map((fieldId, index) => ({ id: `check-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
      rows: [{ id: "header", cells: check.fields.map(value => ({ value })) }, ...check.rows.map((cells, index) => ({ id: `row-${String(index)}`, cells: cells.map(value => ({ value })) }))] }] });
    return { entry: 1, typeId: REFERENCE_CHECK_ID, libraryId: extra.libraryId, sheetId: "sheet", expectedVersion: library.read(extra.libraryId).version };
  });
  const run = canonical.start(root.descriptor, input, { dryRun: options.dryRun ?? false, ...options.selection, workbookReferences: [
    ...saved.workbook.sheets.map(({ id: sheetId }) => ({ entry: 1, libraryId: saved.libraryId, sheetId, expectedVersion: referenceVersion })), ...checks] });
  return { input, run, pagesByDocument };
}

function i9Actions({ database, clock }: OpenI9, { library, saved }: ReturnType<typeof createRoster>,
  { canonical }: ReturnType<typeof i9Execution>, { run, pagesByDocument }: Awaited<ReturnType<typeof startI9>>) {
  const changeDefaultReference = () => {
    const workbook = structuredClone(library.read(saved.libraryId).workbook);
    for (const row of workbook.sheets[0].rows.slice(1)) row.cells[1].value = "999999999";
    const other = library.create({ name: "New default", themes: [], hasFormulas: false, sheets: workbook.sheets });
    library.operatorOperation(other.libraryId, "new-default-type", { kind: "metadata", expectedVersion: 1,
      metadata: { typeId: I9_CHECK_REFERENCE.typeId, sharePoint: null } });
    const type = library.types().find(type => type.id === I9_CHECK_REFERENCE.typeId); assert.ok(type);
    database.authority.workbooks.putType({ ...type, defaultWorkbookId: other.libraryId });
    return other.libraryId;
  };
  const approveNext = () => {
    const child = database.authority.runs.listChildren(run.envelope.runId).find(child => child.envelope.workflow === "ocr" && child.lifecycle.state === "parked-gate"); assert.ok(child);
    let review = database.authority.ocrReviews.latest(child.envelope.runId); assert.ok(review);
    const { records, seed } = review;
    const pageFacts = pagesByDocument.get(seed.review.accounting.manifest.document.sha256); assert.ok(pageFacts);
    for (const record of records) {
      const [sourcePage] = ocrRecordSourcePages(seed.review.records, record); assert.ok(sourcePage);
      const eid: string | undefined = pageFacts[sourcePage - 1]?.eid; assert.ok(eid);
      const answers = record.fields.answers.map(answer => answer.path === "dateOfBirth" && answer.state === "read"
        ? { ...answer, raw: "02/03/2001", value: "2001-02-03" } : answer);
      const fields = { ...record.fields, answers, answersFingerprint: answersFingerprint(answers) };
      const command: z.input<typeof CommandRequestSchema> = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "ocr-review",
        type: "correct-ocr-record", target: { runId: child.envelope.runId, expectedRevision: review.revision },
        payload: { recordId: record.recordId, fields, assertedEid: eid } };
      assert.equal(canonical.kernel.execute(command).state, "applied");
      const next = database.authority.ocrReviews.latest(child.envelope.runId); assert.ok(next); review = next;
    }
    const current = database.authority.runs.get(child.envelope.runId); assert.ok(current);
    const selected = review.records.filter(record => !record.discarded);
    const commandId = randomUUID(), snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: commandId, sourceRunId: child.envelope.runId, revision: review.revision,
      reviewDigest: ocrReviewDigest(review), selectedRecordIds: selected.map(record => record.recordId), records: selected, approvedBy: "local-operator", approvedAt: clock.now().toISOString() });
    assert.equal(canonical.kernel.execute({ commandId, requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
      target: { runId: child.envelope.runId, gateId: "approve-records", expectedVersion: current.version }, payload: {
        result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: { snapshotId: commandId, sourceRunId: child.envelope.runId,
          revision: review.revision, digest: ocrSnapshotDigest(snapshot) } },
        ocrApproval: { expectedRevision: review.revision, reviewDigest: ocrReviewDigest(review), selectedRecordIds: snapshot.selectedRecordIds },
      } }).state, "applied");
    return child.envelope.runId;
  };
  return { changeDefaultReference, approveNext };
}

export function createI9CheckStartWorld() {
  const world = createRunExecutorTestWorld();
  return { cleanup: world.cleanup, async fixture(options: StartOptions = {}) {
    const opened = await openI9(world, options);
    const { harness, database, clock, admission, artifacts, root, publishCalls, fieldReads, projections } = opened;
    const roster = createRoster(opened, options);
    const { library, saved, referenceVersion } = roster;
    const execution = i9Execution(opened, roster);
    const { canonical, readRefusals } = execution;
    const started = await startI9(opened, roster, execution, options);
    const { run, input } = started;
    const { changeDefaultReference, approveNext } = i9Actions(opened, roster, execution, started);
    return { searches: opened.searches, harness, database, clock, admission, artifacts, canonical, run, input, root, library, referenceId: saved.libraryId,
      referenceVersion, changeDefaultReference, readRefusals, approveNext, publishCalls, fieldReads, projections, plan: canonical.plans.at(-1) };
  } };
}
