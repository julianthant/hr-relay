import { OcrPageWorkflowInputSchema } from "../../../../src/models/workflows/ocr-page/input.js";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { createWorkbookLibraryAdapter } from "../../../../src/backend/processing/providers/workbook-library-adapter.js";
import { ocrModule } from "../registered-workflows.js";
import type { SpanEmitter } from "../../../../src/backend/logs/span-emitter.js";
import type { createRetainedApprovedRecordReader } from "../../fixtures/ocr/retained-approved-records.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createApprovedOcrRecordReader } from "../../../../src/backend/runs/lifecycle/approved-ocr-records.js";
import { createOcrApprovedSnapshotAdapter } from "../../../../src/backend/processing/providers/ocr-approved-snapshot-adapter.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { CHILD_ONLY_WORKFLOW_MODULES, SERVER_REGISTRY, workflowModuleOf, childWorkflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createOcrCheckpointPublication } from "../../../../src/backend/runs/lifecycle/ocr-checkpoint-publication.js";
import { createOcrSourceService } from "../../../../src/backend/runs/commands/ocr-source-service.js";
import { createContentAddressedArtifactWriter, inspectArtifactDeletionFile } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { ExtractPdfPages, type ExtractPdfPagesOutputSchema } from "../../../../src/models/processing/extraction/extract-pdf-pages.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineServiceStore, defineTaskStoreRegistry, defineWorkflowStore, type RegisteredTaskStore } from "../../../../src/workflow-kit/task-registry.js";
import type { SubmittedExtraction } from "../../../../src/models/ocr/extraction.js";
import { READ_AT } from "../../fixtures/ocr/source-pages.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import type { BoundProfileStorageFixture } from "../admission-fixture.js";
import type { createRunExecutorTestWorld } from "./run-executor-world.js";
import { boundProfileAdmission } from "../synthetic-database-admission.js";
import type { z } from "zod";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";
import { retainedOcrModule, retainedOcrStore, retainedOcrCheckpointPublication } from "../../fixtures/ocr/retained-review-producer.js";
import { ocrWorkflowStore } from "../../../../src/workflows/ocr/task-registry.js";
import { type OcrFormType } from "../../../../src/models/ocr/form-registry.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { testRunLifecycle } from "../../fixtures/run-lifecycle-fixtures.js";
import type { SessionFactoryHarness } from "../phase1f-executor-harness.js";
import { compileWorkflow, composeWorkflowModule, type WorkflowModule } from "../../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactWorkflow } from "../../../../src/workflows/emergency-contact/workflow.js";
import { ocrPageStore } from "../../../../src/workflows/ocr-page/task-registry.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { readManualOcrReadingTask } from "../../../../src/workflows/ocr-page/tasks/read-manual-reading.js";
import { createDeterministicI9Driver } from "../../../../src/backend/systems/i9/driver/fake.js";
import { I9LookupError, type I9LookupInput } from "../../../../src/models/systems/i9/read-section2-signer.js";
import { sessionFactoryHarness } from "../phase1f-executor-harness.js";
import type { ChatGptOcrAdapter } from "../../../../src/backend/processing/providers/provider-client.js";
import { OCR_EXTRACTION_RESPONSE_HASH, OcrExtractionRequestSchema } from "../../../../src/models/processing/ocr/extract-form-page.js";
import { ProviderAdapterOutcomeSchema } from "../../../../src/models/providers/providers.js";

interface ReviewedPageFacts {
  readonly employeeName: string;
  readonly contactName: string;
  readonly correctedContactName: string;
}

export type OcrFixtureStartSteps = Pick<Parameters<ReturnType<typeof canonicalChildExecution>["start"]>[2], "selectedStepKeys" | "stepOmissions">;

type World = ReturnType<typeof createRunExecutorTestWorld<BoundProfileStorageFixture>>;
export type ReviewOptions = Readonly<{ actorId?: string; onbaseFiling?: "file" | "skip"; record?: boolean; release?: boolean; pageCount?: number;
  inquiryReceipt?: import("../../../../src/backend/systems/servicenow/driver-declaration.js").InquiryReceiptReader;
  retainedProducer?: boolean; coordinator?: boolean; fileName?: string; dryRun?: boolean; extractWithOcr?: boolean;
  parent?: WorkflowModule; ocr?: Pick<WorkflowModule, "descriptor"> & Partial<Pick<WorkflowModule, "stores">>; ocrPage?: WorkflowModule;
  startSteps?: OcrFixtureStartSteps;
  lookupNames?: readonly string[]; employeeIds?: readonly (string | null)[]; recordPages?: readonly number[]; pauseAtLookup?: boolean; holdPages?: boolean; formType?: OcrFormType; sessions?: SessionFactoryHarness;
  failManualPageOnce?: number; earlierWriteIntentId?: string; stopAfterPageFailure?: boolean; ocrProviderAvailable?: () => boolean;
  subscriptionAnswers?: NonNullable<SubmittedExtraction["record"]>["answers"] | undefined;
  failSubscriptionPageOnce?: number;
  disconnectSubscriptionPageOnce?: number;
  subscriptionModel?: string;
  onSubscriptionRead?: () => void;
  signerLookup?: Readonly<{ firstNames: readonly string[]; failOnce?: string }>;
  reviewedPages?: readonly ReviewedPageFacts[]; operatorEvidence?: boolean;
  screenshotCapture?: NonNullable<Parameters<World["executorHarness"]>[0]>["screenshotCapture"];
  member?: WorkflowModule;
  approvedReader?: typeof createRetainedApprovedRecordReader;
  approvedStore?: RegisteredTaskStore;
  manualPageFailure?: (sourcePage: number) => boolean;
  onSpan?: (event: Parameters<SpanEmitter["emit"]>[0]) => void;
  onTransactionSettled?: (run: RunRecord) => void;
  adoptExisting?: boolean; ids?: { readonly uuid: () => string }; documentBytes?: Uint8Array;
  rosterSheets?: "agreeing" | "conflicting" | "two-conflicts" | "unusable-name";
  rerunAfterRosterChoice?: boolean;
  onHarness?: (harness: Awaited<ReturnType<World["executorHarness"]>>) => void;

  checks?: readonly Readonly<{ name: string; sheet: string; fields: readonly string[]; rows: readonly (readonly string[])[] }>[] }>;
function rendering() {
  const rendered: { value?: z.output<typeof ExtractPdfPagesOutputSchema> } = {};
  const render = defineTask(ExtractPdfPages, { sessions: [], async run({ ctx }) {
    assert.ok(rendered.value);
    ctx.recordData([
      { direction: "read", field: "pageCount", value: rendered.value.pageCount },
      { direction: "read", field: "pages", value: rendered.value.pages },
    ]);
    return rendered.value;
  } });
  return { rendered, render };
}

function reviewDrivers(options: ReviewOptions) {
  let failedPage = false;
  let failedSigner = false;
  const signerReads: string[] = [];
  const pageReads: number[] = [];
  const sessions = options.signerLookup === undefined ? options.sessions : sessionFactoryHarness({ i9: () => ({
    ...createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: READ_AT }),
    async readSection2Signer(input: I9LookupInput) {
      signerReads.push(input.firstName);
      if (!failedSigner && input.firstName === options.signerLookup?.failOnce) {
        failedSigner = true;
        throw new I9LookupError();
      }
      return { i9Status: "not-found" as const, signerName: "" as const };
    },
  }) });
  const manualReading = defineTask(readManualOcrReadingTask.contract, {
    sessions: [], async run(args) {
      pageReads.push(args.input.page.sourcePage);
      if (options.manualPageFailure?.(args.input.page.sourcePage) === true) return args.ctx.fail("INCONSISTENT_INPUTS", "Synthetic manual page reading refused.");
      if (!failedPage && args.input.page.sourcePage === options.failManualPageOnce) {
        failedPage = true;
        if (options.earlierWriteIntentId !== undefined) {
          throw new TaskError(readManualOcrReadingTask.contract.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save is unresolved.", { earlierWriteIntentId: options.earlierWriteIntentId });
        }
        return args.ctx.fail("INCONSISTENT_INPUTS", "Synthetic first page-read failure.");
      }
      return readManualOcrReadingTask.impl.run(args);
    },
  });
  const pages = defineWorkflowStore("ocr-page", { ...ocrPageStore.tasks, readManualReading: manualReading });
  return { sessions, pages, signerReads, pageReads, get failedPage() { return failedPage; }, get failedSigner() { return failedSigner; } };
}

function reviewStores(options: ReviewOptions, { pages }: ReturnType<typeof reviewDrivers>, { render }: ReturnType<typeof rendering>) {
  const ocrTasks = options.ocr?.stores?.find(store => store.namespace === ocrWorkflowStore.namespace)
    ?? (options.retainedProducer === true ? retainedOcrStore : ocrWorkflowStore);
  const entries: readonly RegisteredTaskStore[] = [...taskStoreRegistry.stores.filter(store => !["extraction", "workflow:ocr", "workflow:ocr-page"].includes(store.namespace)
    && store.namespace !== options.approvedStore?.namespace), ...(options.approvedStore === undefined ? [] : [options.approvedStore]), pages,
    defineServiceStore("extraction", { render }), ocrTasks];
  const tasks = entries.flatMap(store => Object.values(store.tasks));
  const stores = defineTaskStoreRegistry(entries, { scenarioIds: [...new Set(tasks.flatMap(task => task.contract.scenarios))],
    tasks: tasks.map(task => ({ id: task.contract.id, effect: task.contract.effect })) });
  return stores;
}

function reviewCoordinator(options: ReviewOptions, ocr: AnyWorkflowDescriptor, member: WorkflowModule | undefined) {
  if (options.coordinator !== true) return undefined;
  const coordinator = workflowModuleOf("emergency-contact");
  if (options.parent !== undefined || (ocr === ocrModule.descriptor
    && member?.descriptor === childWorkflowModuleOf("emergency-contact", "emergency-contact-member").descriptor)) return coordinator;
  return composeWorkflowModule(compileWorkflow({ ...emergencyContactWorkflow }), coordinator.stores);
}

async function openReview(world: World, options: ReviewOptions) {
  const actorId = options.actorId ?? "local-operator";
  if (options.reviewedPages !== undefined) assert.equal(options.reviewedPages.length, options.pageCount);
  const renderer = rendering();
  const ocrRoot = options.ocr ?? (options.retainedProducer === true ? retainedOcrModule : ocrModule);
  const member = options.member ?? (options.coordinator === true ? childWorkflowModuleOf("emergency-contact", "emergency-contact-member") : undefined);
  const coordinator = reviewCoordinator(options, ocrRoot.descriptor, member);
  const root = options.parent ?? coordinator ?? ocrRoot;
  const drivers = reviewDrivers(options);
  const { sessions } = drivers;
  const stores = reviewStores(options, drivers, renderer);
  const harness = await world.executorHarness({ descriptor: root.descriptor, stores,
    ...(sessions === undefined ? {} : { sessions }),
    ...(options.screenshotCapture === undefined ? {} : { screenshotCapture: options.screenshotCapture }),
    ...(options.adoptExisting === true ? { existingProfile: true } : {}),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
  });
  options.onHarness?.(harness);
  const { database, path, clock } = harness.authority;
  return { actorId, options, ...renderer, drivers, root, ocrRoot, coordinator, member, stores, harness, database, path, clock };
}

type OpenReview = Awaited<ReturnType<typeof openReview>>;

async function reviewStorage({ database, clock, path, options }: OpenReview) {
  const workbooks = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const runWorkbooks = createRunWorkbookService({ database, clock });
  const rosterSheet = (id: string, data: readonly (readonly [string, string | boolean])[]) => ({
    id, name: id === "people" ? "People" : "Archive", width: 2, hidden: [], headerRow: 1,
    columnBindings: ["eid", "fullName"].map((fieldId, index) => ({ id: fieldId, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: [{ value: "EID" }, { value: "Name" }] }, ...data.map(([eid, name], index) => ({
      id: `person-${index}`, cells: [{ value: eid }, { value: name }],
    }))],
  });
  const roster = options.adoptExisting === true ? undefined : workbooks.create({ name: "OCR roster", themes: [], hasFormulas: false,
    sheets: options.rosterSheets === undefined ? [rosterSheet("people", [])] : [
      rosterSheet("people", [["10000001", options.rosterSheets === "unusable-name" ? true : "Example, Alex"],
        ...(options.rosterSheets === "two-conflicts" ? [["10000002", "Example, James"] as const] : [])]),
      rosterSheet("archive", [["10000001", options.rosterSheets === "agreeing" ? "Example, Alex" : "Example, Alexander"], ["10000002", "Example, Jamie"]]),
    ] });
  if (roster !== undefined) {
    database.authority.workbooks.putType({ id: "ocr-roster", name: "OCR roster", keyFieldId: "eid", fields: ["eid", "fullName"], defaultWorkbookId: null });
    workbooks.operatorOperation(roster.libraryId, "set-roster-type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: "ocr-roster", sharePoint: null } });
  }
  const admission = boundProfileAdmission(path);
  const artifacts = createContentAddressedArtifactWriter({ admission }); await artifacts.ready;
  const artifactReader = createServerVerifiedArtifactReader({ admission }); await artifactReader.ready;
  return { workbooks, runWorkbooks, roster, admission, artifacts, artifactReader };
}

function reviewSequencer({ options, database, stores, harness, clock }: OpenReview) {
  const sequencer = options.dryRun === true || options.member !== undefined ? createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores, authority: database,
    sessions: harness.manager, emitter: harness.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: harness.scheduler,
    taskDeadlineMs: 60_000, operator: "local-operator", log: harness.deps.log }) : undefined;
  const writeSequencer = sequencer === undefined ? undefined : { ...sequencer, async executeTransaction(...args: Parameters<typeof sequencer.executeTransaction>) {
    const settled = await sequencer.executeTransaction(...args);
    options.onTransactionSettled?.(args[0].run);
    return settled;
  } };
  return writeSequencer;
}

function reviewProvider({ clock, options }: OpenReview) {
  let ocrCalls = 0, failed = false;
  const provider: ChatGptOcrAdapter = { capability: "ocr.extract", policy: { kind: "chatgpt-subscription-only", timeoutMs: 120_000 }, async invoke(request) {
    ocrCalls++;
    options.onSubscriptionRead?.();
    assert.equal(options.ocrProviderAvailable?.(), true, "Unexpected OCR provider call while unavailable");
    const { formType, page, sourcePage } = OcrExtractionRequestSchema.parse(request.payload.value);
    if (!failed && options.failSubscriptionPageOnce === sourcePage) {
      failed = true;
      return ProviderAdapterOutcomeSchema.parse({
        response: { state: "unavailable", reason: { code: "adapter-unavailable", message: "OCR provider not connected" } },
        evidence: { summary: "Synthetic page reading failure", capturedAt: clock.now().toISOString() },
      });
    }
    const answers = options.recordPages === undefined || options.recordPages.includes(sourcePage) ? options.subscriptionAnswers : undefined;
    const value = { formType, sourcePage, sourceSha256: page.sha256, pageKind: answers === undefined ? "blank" : "emergency-contact",
      record: answers === undefined ? null : { answers },
      source: { kind: "provider", providerId: "chatgpt-subscription", modelId: options.subscriptionModel ?? "synthetic-test-model" }, readAt: clock.now().toISOString() };
    return ProviderAdapterOutcomeSchema.parse({ response: { state: "produced", value: { schemaHash: OCR_EXTRACTION_RESPONSE_HASH, value } },
      evidence: { summary: "Synthetic blank page", capturedAt: value.readAt } });
  } };
  let disconnected = false;
  function adapter(run: RunRecord) {
    if (!disconnected && options.disconnectSubscriptionPageOnce !== undefined && run.envelope.workflow === "ocr-page"
      && OcrPageWorkflowInputSchema.parse(run.input.parsed.value).page.sourcePage === options.disconnectSubscriptionPageOnce) {
      disconnected = true;
      return {};
    }
    return { "ocr.extract": provider };
  }
  return { adapter, ocrCalls: () => ocrCalls };
}

export async function prepareReview(world: World, options: ReviewOptions) {
  const opened = await openReview(world, options);
  const { root, ocrRoot, coordinator, member, harness, database, path, clock } = opened;
  const { adapter, ocrCalls } = reviewProvider(opened);
  const storage = await reviewStorage(opened);
  const { workbooks, runWorkbooks, admission, artifacts, artifactReader } = storage;
  const resolve = (id: string) => id === root.descriptor.id ? root.descriptor : id === "ocr" ? ocrRoot.descriptor
    : id === options.ocrPage?.descriptor.id ? options.ocrPage.descriptor
    : id === coordinator?.descriptor.id ? coordinator.descriptor : id === member?.descriptor.id ? member.descriptor
    : (CHILD_ONLY_WORKFLOW_MODULES.find(module => module.descriptor.id === id) ?? SERVER_REGISTRY[id])?.descriptor;
  const writeSequencer = reviewSequencer(opened);
  const notes = options.operatorEvidence === true ? createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }) : undefined;
  const verifyOcrRerunPdf = (ref: Parameters<typeof inspectArtifactDeletionFile>[1]) => { inspectArtifactDeletionFile(admission, ref); };
  const canonical = canonicalChildExecution({ ...harness.deps, ...(options.inquiryReceipt === undefined ? {} : { inquiryReceipt: options.inquiryReceipt }), emitter: { emit: event => {
    harness.deps.emitter.emit(event);
    options.onSpan?.(event);
  } }, artifacts, ...(writeSequencer === undefined ? {} : { writeSequencer }) }, database, path, { resolve,
    checkpointPublication: options.retainedProducer === true ? retainedOcrCheckpointPublication : createOcrCheckpointPublication,
    options: { workbooks, ...(options.ocrProviderAvailable === undefined ? {} : { ocrProviderAvailable: options.ocrProviderAvailable }),
      verifyOcrRerunPdf,
      resources: (reader, run) => { const claim = runClaim(run); assert.ok(claim); const descriptor = resolve(run.envelope.workflow); assert.ok(descriptor);
      const needsPlanEvidence = notes !== undefined && descriptorRuntimeNodes(descriptor).some(node => node.kind === "transaction");
      return { ...(!needsPlanEvidence ? {} : { taskNotes: notes }), providers: { configSnapshots: database.authority.configSnapshots,
      idFactory: { next: () => randomUUID() }, adapters: { ...adapter(run), ...(options.checks === undefined ? {} : { "workbooks.library": createWorkbookLibraryAdapter({ repository: database.authority.workbooks, runId: run.envelope.runId, clock,
        references: { runId: run.envelope.runId, write: () => { throw new Error("the reference check must not write a reference"); }, readFields: command => runWorkbooks.readReferenceFields(run, command) } }) }),
        "ocr.approved-snapshot": createOcrApprovedSnapshotAdapter({clock,
        reader: options.approvedReader === undefined
          ? createApprovedOcrRecordReader({database,run,reader,resolveDescriptor:resolve,assertCurrent:()=>admission.assertProfileRuntime()})
          : options.approvedReader({database,run,reader,resolveDescriptor:resolve,assertCurrent:()=>admission.assertProfileRuntime()}),
      }) } } }; } } });
  const sources = createOcrSourceService({ database, reader: canonical.lifecycle, clock, artifacts, artifactReader,
    assertCurrent: () => admission.assertProfileRuntime() });
  return { ...opened, ...storage, resolve, canonical, sources, ocrCalls, verifyOcrRerunPdf };
}

export type Review = Awaited<ReturnType<typeof prepareReview>>;
