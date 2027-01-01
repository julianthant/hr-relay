import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { createWorkbookLibraryAdapter } from "../../../../src/backend/processing/providers/workbook-library-adapter.js";
import { createOnbaseDriver } from "../../../../src/backend/systems/onbase/driver/interpreter.js";
import { extractOnbasePage } from "../../../../src/backend/systems/onbase/tasks/read-source-page.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { authenticateOriginalDelegationGroup } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { ONBASE_EXAMPLE_INPUT, OnbaseInputSchema } from "../../../../src/models/systems/onbase/import-document.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { onbaseFilingParent, onbaseFilingReferenceWorkbook, syntheticOnbaseFilingInput } from "../../fixtures/onbase-filing-parent.js";
import { onbaseModule } from "../registered-workflows.js";
import { sessionFactoryHarness } from "../phase1f-executor-harness.js";
import { fakeOnbasePage } from "../browser/fake-onbase-page.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import { onbaseFilingFixture } from "./onbase-filing-fixture.js";
import type { createRunExecutorTestWorld } from "./run-executor-world.js";

type World = ReturnType<typeof createRunExecutorTestWorld>;
type Mode = "dry-run" | "already-filed" | "committed" | "lost-acknowledgement";
type StartSelection = Pick<Parameters<ReturnType<typeof canonicalChildExecution>["start"]>[2], "selectedStepKeys" | "stepOmissions">;

async function setup(world: World, mode: Mode, descriptor: AnyWorkflowDescriptor) {
  const { bytes, document } = await onbaseFilingFixture();
  const saved = mode === "already-filed"
    ? [{ id: "900001", eid: ONBASE_EXAMPLE_INPUT.ucpathId, bytes: await extractOnbasePage(bytes, 2) }] : undefined;
  const page = fakeOnbasePage({ lostClick: mode === "lost-acknowledgement", saved });
  const sessions = sessionFactoryHarness({ onbase: () => createOnbaseDriver(() => undefined, page.page, harness.authority.clock) });
  const harness = await world.executorHarness({ descriptor, sessions });
  const { database, clock, path, stateRoot } = harness.authority;
  const sequencer = createWriteSequencer({ lifecycle: harness.deps.lifecycle, stores: harness.deps.stores, authority: database,
    sessions: harness.manager, emitter: harness.emitter.emitter, clock, ids: harness.deps.ids, scheduler: harness.scheduler,
    taskDeadlineMs: 60000, operator: "local-operator", log: harness.deps.log });
  let sourceOpens = 0;
  const resolve = (id: string) => [descriptor, onbaseFilingParent.descriptor].find(candidate => candidate.id === id);
  const library = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const savedReference = library.create(onbaseFilingReferenceWorkbook);
  const workbookReferences = [{ entry: 1, typeId: "reference-check", libraryId: savedReference.libraryId,
    sheetId: "sheet", expectedVersion: library.read(savedReference.libraryId).version }];
  const runWorkbooks = createRunWorkbookService({ database, clock, resolveDescriptor: resolve });
  const execution = canonicalChildExecution({ ...harness.deps, writeSequencer: sequencer, artifacts: {
    open: async () => { sourceOpens++; return Readable.from([bytes]); },
    put: async () => { throw new Error("unexpected artifact write"); },
  } }, database, path, { resolve, options: { workbooks: library, resources: (_reader, run) => ({
    providers: { configSnapshots: database.authority.configSnapshots, idFactory: { next: randomUUID },
      adapters: { "workbooks.library": createWorkbookLibraryAdapter({ repository: database.authority.workbooks,
        runId: run.envelope.runId, clock, references: { runId: run.envelope.runId,
          write: () => { throw new Error("the filing reference check must not write a reference"); },
          readFields: command => runWorkbooks.readReferenceFields(run, command),
        } }) },
    },
  }) } });
  const input = OnbaseInputSchema.parse({ ...ONBASE_EXAMPLE_INPUT, sourcePage: 2, document });
  return { input, bytes, page, database, clock, stateRoot, resolve, execution, profile: harness.authority.profile, workbookReferences,
    sourceOpens: () => sourceOpens };
}

type Setup = Awaited<ReturnType<typeof setup>>;

export function filingChild(fixture: Pick<Setup, "database">, home: RunRecord) {
  const { database } = fixture;
  const manifests = database.authority.delegationManifests.listByParentRun(home.envelope.runId);
  assert.equal(manifests.length, 1);
  const [manifest] = manifests;
  assert.ok(manifest);
  assert.equal(manifest.edgeId, "onbase-filing");
  const proof = authenticateOriginalDelegationGroup(database.authority, manifest);
  assert.equal(proof.children.length, 1);
  const [child] = proof.children;
  assert.ok(child);
  assert.equal(child.original.envelope.workflow, onbaseModule.descriptor.id);
  const run = database.authority.runs.get(child.original.envelope.runId);
  assert.ok(run);
  return run;
}

async function admitCompetingOwner(fixture: Setup, signal: AbortSignal, input: ReturnType<typeof OnbaseInputSchema.parse>) {
  const { database, execution } = fixture;
  const home = execution.start(onbaseFilingParent.descriptor, syntheticOnbaseFilingInput(input), { dryRun: false, workbookReferences: fixture.workbookReferences });
  const yielded = await execution.step(home, signal);
  assert.equal(yielded.run.envelope.runId, home.envelope.runId);
  assert.equal(yielded.outcome.state, "yielded-delegation");
  const child = filingChild(fixture, home);
  const runtime = database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const claimed = execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: home.envelope.workflow,
    workerId: yielded.claim.workerId, runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok((claimed.state === "applied" || claimed.state === "applied-already") && "run" in claimed, JSON.stringify(claimed));
  assert.equal(claimed.run.envelope.runId, child.envelope.runId);
  return claimed.run;
}

async function runOnbase(world: World, mode: Mode, selection?: StartSelection, descriptor: AnyWorkflowDescriptor = onbaseModule.descriptor) {
  const fixture = await setup(world, mode, descriptor);
  const { input, database, page, execution } = fixture;
  const dryRun = mode === "dry-run" || mode === "already-filed";
  const delegated = descriptor === onbaseModule.descriptor;
  const home = delegated ? execution.start(onbaseFilingParent.descriptor, syntheticOnbaseFilingInput(input), { dryRun, workbookReferences: fixture.workbookReferences,
    selectedStepKeys: ["onbase-filing"],
    ...(selection?.stepOmissions === undefined ? {} : {
      stepOmissions: selection.stepOmissions.map(entry => ({ ...entry, workflow: descriptor.id })),
    }),
  }) : execution.start(descriptor, input, { dryRun, ...selection });
  const { outcomes } = await execution.execute(home, world.SIGNAL);
  const run = delegated ? filingChild(fixture, home) : database.authority.runs.get(home.envelope.runId);
  assert.ok(run);
  const runId = run.envelope.runId;
  const result = outcomes.find(outcome => outcome.runId === runId);
  assert.ok(result);
  const failures = database.authority.failures.listByRun(runId);
  assert.equal(result.state, mode === "lost-acknowledgement" ? "parked-write" : "done", JSON.stringify(failures.map(failure => failure.summary)));
  const manualImport = run.envelope.stepOmissions?.some(({ step }) => step === "import-document") === true;
  assert.equal(page.actions.filter(action => action === "click:Import").length, dryRun || manualImport ? 0 : 1);
  const intents = database.authority.writeIntents.listByRun(runId);
  const stored = database.authority.runResults.get(runId);
  if (dryRun) assert.deepEqual(database.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  if (mode === "lost-acknowledgement") assert.equal(intents[0]?.status, "parked");
  if (mode === "committed") assert.ok(stored);
  return { ...fixture, home, run, runId, intents, stored, sourceOpens: fixture.sourceOpens(), actions: page.actions, reader: execution.lifecycle,
    admitCompetingOwner: (ownerInput: ReturnType<typeof OnbaseInputSchema.parse>) => admitCompetingOwner(fixture, world.SIGNAL, ownerInput) };
}

export function createOnbaseExecutionWorld(world: World) {
  return { cleanup: world.cleanup, SIGNAL: world.SIGNAL, runOnbase: runOnbase.bind(undefined, world) };
}
