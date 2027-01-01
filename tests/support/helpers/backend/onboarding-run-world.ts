import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { type Eid } from "../../../../src/rules/identity/ids.js";
import { defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { createSyntheticOnboarding, syntheticI9Store } from "../../fixtures/onboarding-module.js";
import { i9Store } from "../../../../src/backend/systems/i9/task-registry.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { childWorkflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/operator.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import { healthyCrmDriver, healthyUcpathDriver, ManualScheduler, recordingLogger, recordingTimelineEmitter, sessionFactoryHarness, sessionManagerFor } from "../phase1f-executor-harness.js";
import { duoCeremonyGatesOver } from "../duo-ceremony-fixtures.js";
import { testRunLifecycle } from "../../fixtures/run-lifecycle-fixtures.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import type { I9LookupInput } from "../../../../src/models/systems/i9/read-section2-signer.js";
import type { I9Driver } from "../../../../src/models/ui/i9.js";
import type { RunBrowserScreenshotCapture } from "../../../../src/workflow-kit/diagnostics.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../../../src/models/workflows/onboarding/roster.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint } from "../../../../src/models/workflow/gates.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { CrmReadHireData } from "../../../../src/models/systems/crm/read-hire-data.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { ProtectedInputBinding } from "../../../../src/models/write-safety/protected-input.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { createWorkbookLibraryAdapter } from "../../../../src/backend/processing/providers/workbook-library-adapter.js";
import type { ProviderAdapter } from "../../../../src/workflow-kit/providers.js";
import { createDeterministicI9Driver } from "../../../../src/backend/systems/i9/driver/fake.js";
import { deterministicHireOperations } from "../../../../src/backend/systems/ucpath/driver/hire-fake.js";
import { UCPATH_HIRE_SUBJECT } from "../../../../src/models/ui/ucpath-hire.js";
import type { z } from "zod";
import { SearchPersonMatchOutputSchema } from "../../../../src/models/systems/ucpath/search-person-match.js";
import { ONBOARDING_WRITE_REVIEW_GATE, OnboardingWriteApprovalSchema } from "../../../../src/models/workflows/onboarding/read-write-plan.js";

import { createWorld, openOnboarding } from "./onboarding-roster.js";

type Fixture = Awaited<ReturnType<typeof openOnboarding>>;
type World = ReturnType<typeof createWorld>;
type ExecutionFault = "gate-missing" | "legal-name" | "lived-name" | "checkpoint" | "command" | "audit-missing" | "audit-changed" | "native-missing" | "native-changed";
type ExecutionOptions = {
  match?: "unique" | "missing" | "duplicate"; dryRun?: boolean; mode?: "new-hire" | "rehire"; selectedRow?: boolean | "archive"; second?: "same" | "other" | "conflicting" | "conflicting-worksheet" | "worksheet" | "blank-first-worksheet"; legalName?: string; livedName?: string; crmReadFails?: boolean;
  rosterEmail?: string; crmEmail?: string;
  protectedSubmissionBindings?: readonly ProtectedInputBinding[];
  personMatch?: z.output<typeof SearchPersonMatchOutputSchema>; ssn?: string;

  cancelAfterFiling?: boolean;
  hire?: Omit<Parameters<typeof deterministicHireOperations>[0], "now">;
  newHireReceiptEid?: Eid;
  i9?: Partial<Omit<Parameters<typeof createDeterministicI9Driver>[0], "now">>;
  readSigner?: I9Driver["readSection2Signer"];
  i9LookupDescriptor?: AnyWorkflowDescriptor;
  screenshotCapture?: RunBrowserScreenshotCapture;
};
function onboardingSessions(f: Fixture, options: ExecutionOptions) {
  const i9 = createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, ...options.i9, now: f.clock.now().toISOString() });
  const hire = deterministicHireOperations({ ...options.hire, now: f.clock.now().toISOString() });
  const calls: { system: string; input: unknown }[] = [];
  const sessions = sessionFactoryHarness({
    crm: () => ({ ...healthyCrmDriver(), readHireData: async (input: { email: string }) => {
      calls.push({ system: "crm", input });
      if (options.crmReadFails === true) throw new Error("synthetic CRM read failure");
      const crm = CrmReadHireData.example;
      const email = options.crmEmail;
      return { ...crm, requestedEmail: input.email, ...(email === undefined ? {} : { personalEmail: email }),
        fields: { ...crm.fields, ...(email === undefined ? {} : { email }), ...(options.ssn === undefined ? {} : { ssn: options.ssn }) } };
    } }),
    ucpath: () => {
      const base = healthyUcpathDriver();
      return { ...base, ...hire, read: async (id: Parameters<typeof base.read>[0]) => id === UCPATH_HIRE_SUBJECT ? hire.readHireSubject() : base.read(id),
        submitHire: async (capability: Parameters<typeof hire.submitHire>[0]) => {
          const receipt = await hire.submitHire(capability);
          const eid = options.newHireReceiptEid;
          if (options.mode !== "new-hire" || eid === undefined) return receipt;
          const row = hire.rows.find(candidate => candidate.transactionId === receipt.transactionId);
          assert.ok(row);
          row.emplId = eid;
          return { ...receipt, emplId: eid };
        },
        searchPersonMatch: async (input: unknown) => {
          calls.push({ system: "ucpath", input }); return options.personMatch ?? { hits: [], confirmed: [], dropped: [] };
        } };
    },
    i9: () => ({ ...i9, readSection2Signer: async (input: I9LookupInput) => {
      calls.push({ system: "i9", input });
      return options.readSigner === undefined ? i9.readSection2Signer(input) : options.readSigner(input);
    } }),
  });
  return { i9, hire, calls, sessions };
}

async function executionFor(f: Fixture, { descriptor, managers }: World, options: ExecutionOptions, corruptAssertedSubject: boolean) {
  const stores = defineTaskStoreRegistry(taskStoreRegistry.stores.map(store => store === i9Store ? syntheticI9Store : store), taskStoreRegistry.corpus);
  const drivers = onboardingSessions(f, options);
  const { sessions } = drivers;
  const manager = await sessionManagerFor(sessions, f.clock, undefined,
    { duoCeremony: duoCeremonyGatesOver(f.database, f.clock), screenshotCapture: options.screenshotCapture });
  managers.push(manager);
  const lifecycle = testRunLifecycle(f.database, f.clock), emitter = recordingTimelineEmitter(f.database, f.clock).emitter;
  const scheduler = new ManualScheduler(f.clock), ids = { uuid: randomUUID }, log = recordingLogger().log;
  const writeSequencer = createWriteSequencer({ lifecycle, stores, authority: f.database,
    sessions: manager, emitter, clock: f.clock, ids, scheduler, taskDeadlineMs: 60_000, operator: "local-operator", log });
  const workbooks = createRunWorkbookService({ database: f.database, clock: f.clock,
    resolveDescriptor: id => id === descriptor.id ? descriptor : undefined });
  const adapter: ProviderAdapter<"workbooks.library"> = { capability: "workbooks.library", invoke(request, invocation) {
    const running = f.database.authority.runs.listByWorkflow(descriptor.id).filter(run => run.lifecycle.state === "running");
    assert.equal(running.length, 1); const run = running[0]; assert.ok(run);
    if (options.cancelAfterFiling === true && f.database.authority.writeIntents.listByRun(run.envelope.runId).some(intent => intent.status === "committed")) {
      const cancelled = testRunService(f.database, f.clock).transition({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } });
      assert.equal(cancelled.state, "applied", JSON.stringify(cancelled));
      throw new Error("fixture: the cancel stops the library patch");
    }
    return createWorkbookLibraryAdapter({ runId: run.envelope.runId, repository: f.repository, clock: f.clock,
      references: { runId: run.envelope.runId, write: command => workbooks.write(run, command), writeCopies: command => workbooks.writeCopies(run, command),
        readFields: command => workbooks.readReferenceFields(run, command) } }).invoke(request, invocation);
  } };
  const rawExecution = canonicalChildExecution({ descriptor, stores, authority: f.database,
    lifecycle, sessions: manager, emitter, writeSequencer,
    providers: { adapters: { "workbooks.library": adapter }, configSnapshots: f.database.authority.configSnapshots, idFactory: { next: randomUUID } },
    ...(corruptAssertedSubject ? { publishCheckpoint: () => {} } : {}),
    taskNotes: createNoteTimelineWriter({ repository: f.database.authority.timelineEvents, clock: f.clock }),
    clock: f.clock, ids: { uuid: randomUUID }, scheduler: new ManualScheduler(f.clock), taskDeadlineMs: 60_000,
    log: recordingLogger().log }, f.database, f.profilePath,
    { resolve: id => id === descriptor.id ? descriptor : id === "i9-lookup"
      ? options.i9LookupDescriptor ?? childWorkflowModuleOf("onboarding", "i9-lookup").descriptor : undefined,
    options: { workbooks: { createReferenceCapture: () => f.library.createReferenceCapture() } } });
  return { ...drivers, rawExecution };
}

function reviewExecution(f: Fixture, rawExecution: Awaited<ReturnType<typeof executionFor>>["rawExecution"]) {
  function approve(run: RunRecord, decision: z.input<typeof OnboardingWriteApprovalSchema>) {
    const current = f.database.authority.runs.get(run.envelope.runId); assert.ok(current?.lifecycle.state === "parked-gate" && current.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
    return rawExecution.kernel.execute(CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
      target: { runId: run.envelope.runId, gateId: ONBOARDING_WRITE_REVIEW_GATE, expectedVersion: current.version },
      payload: { result: { schemaHash: deriveSchemaHash(OnboardingWriteApprovalSchema, "output"), value: decision } } }));
  }
  const execution = { ...rawExecution,
    async execute(root: RunRecord, signal: AbortSignal) {
      const first = await rawExecution.execute(root, signal);
      if (first.run?.lifecycle.state !== "parked-gate" || first.run.lifecycle.gateId !== ONBOARDING_WRITE_REVIEW_GATE) return first;
      assert.deepEqual(f.database.authority.writeIntents.listByRun(root.envelope.runId), []);
      assert.deepEqual(f.repository.runOperations(root.envelope.runId), []);
      assert.equal(approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
      const next = await rawExecution.execute(root, signal);
      return { ...next, outcomes: [...first.outcomes, ...next.outcomes] };
    },
  };
  return { approve, execution };
}

function gateFault(fault: ExecutionFault | undefined, gate: ReturnType<AuthorityRepositories["gateResults"]["get"]>) {
  if (gate === undefined || gate.gateId !== ONBOARDING_ROSTER_GATE_ID) return gate;
  if (fault === "gate-missing") return undefined;
  if (fault === "checkpoint") return { ...gate, checkpointFingerprint: FingerprintSchema.parse("b".repeat(64)) };
  if (fault !== "legal-name" && fault !== "lived-name") return gate;
  const selected = OnboardingRosterChoiceSchema.parse(gate.result.value);
  const row = { ...selected.row, references: { ...selected.row.references,
    ...(fault === "legal-name" ? { legalName: "Tampered Applicant" } : { livedName: "Tampered Applicant" }) } };
  const result = { ...gate.result, value: { ...selected, row } };
  return { ...gate, result, checkpointFingerprint: FingerprintSchema.parse(deriveGateResultCheckpointFingerprint(result)) };
}

function injectFaults(f: Fixture, corruptAssertedSubject: boolean) {
  let fault: ExecutionFault | undefined;
  let markSubjectCheckpoint = corruptAssertedSubject;
  let repositoryView: ((repositories: AuthorityRepositories) => AuthorityRepositories) | undefined;
  const transaction = f.database.withAuthorityTransaction.bind(f.database);
  f.database.withAuthorityTransaction = work => transaction(repositories => {
    if (repositoryView !== undefined) return work(repositoryView(repositories));
    if (fault === undefined && !markSubjectCheckpoint) return work(repositories);
    const corruptGate = (gate: ReturnType<AuthorityRepositories["gateResults"]["get"]>) => gateFault(fault, gate);
    return work({ ...repositories,
      runCheckpoints: { ...repositories.runCheckpoints, insert: input => {
        const row = RunCheckpointRecordSchema.parse(input);
        if (!markSubjectCheckpoint || row.nodeId !== "hire-subject") return repositories.runCheckpoints.insert(row);
        const inserted = repositories.runCheckpoints.insert({ ...row, assertion: { step: "ucpath-search", assertedAt: row.writtenAt } });
        markSubjectCheckpoint = false;
        return inserted;
      } },
      gateResults: { ...repositories.gateResults, get: id => corruptGate(repositories.gateResults.get(id)),
        listByRun: id => repositories.gateResults.listByRun(id).flatMap(gate => {
          const retained = corruptGate(gate); return retained === undefined ? [] : [retained];
        }) },
      commands: { ...repositories.commands, get: id => {
        const command = repositories.commands.get(id);
        return fault === "command" && command?.type === "resolve-workbook-reference-row"
          ? { ...command, payload: { sheetId: "archive", rowId: "archive-person" } } : command;
      } },
      commandAudits: { ...repositories.commandAudits, findByCommand: id => {
        const audit = repositories.commandAudits.findByCommand(id);
        if (fault === "audit-missing") return undefined;
        return fault === "audit-changed" && audit?.request.type === "resolve-workbook-reference-row"
          ? { ...audit, request: { ...audit.request, payload: { sheetId: "archive", rowId: "archive-person" } } } : audit;
      } },
      timelineEvents: { ...repositories.timelineEvents, get: id => {
        const event = repositories.timelineEvents.get(id);
        if (event?.payload.kind !== "span" || event.payload.event.t !== "gate.resolved") return event;
        if (fault === "native-missing") return undefined;
        return fault === "native-changed" ? { ...event, payload: { ...event.payload,
          event: { ...event.payload.event, resultHash: "b".repeat(64) } } } : event;
      } },
    });
  });
  return { setFault: (value: ExecutionFault | undefined) => { fault = value; },
    setRepositoryView: (value: typeof repositoryView) => { repositoryView = value; } };
}

export function operatorRunDetail(h: Fixture & Pick<World, "descriptor">, timeline = h.database.authority.timelineEvents) {
  const reader = testRunService(h.database, h.clock);
  const descriptors = { resolve: (id: string) => id === h.descriptor.id ? h.descriptor
    : id === "i9-lookup" ? childWorkflowModuleOf("onboarding", id).descriptor : undefined };
  const projection = createOperatorProjection({ database: h.database, timeline, stateRoot: h.stateRoot, clock: h.clock, reader,
    appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(h.database.authority), descriptors });
  projection.ingestFromTimeline();
  return createOperatorRunDetail({ database: h.database, timeline, stateRoot: h.stateRoot, projection, runReader: reader,
    canonical: { database: h.database, reader, descriptors }, trust: {
      getFailure: id => h.database.authority.failures.get(id), countFailuresByFingerprint: () => 1,
      ensureReceipt: () => assert.fail("failure projection requires no receipt"),
    } });
}

export function createOnboardingRunWorld() {
  const state = createWorld();
  const { managers, fixtureProfiles, world } = state;
  const fixture = openOnboarding.bind(undefined, state);
  function executionWorld(lookup: AnyWorkflowDescriptor | undefined): World {
    return lookup === undefined ? state : { ...state, descriptor: createSyntheticOnboarding(lookup).descriptor };
  }
  async function executionFixture(corruptAssertedSubject = false, options: ExecutionOptions = {}) {
    const initial = executionWorld(options.i9LookupDescriptor);
    const f = await openOnboarding(initial, options.match, options);
    const drivers = await executionFor(f, initial, options, corruptAssertedSubject);
    const review = reviewExecution(f, drivers.rawExecution);
    const faults = injectFaults(f, corruptAssertedSubject);
    const restart = async (overrides: Pick<ExecutionOptions, "i9LookupDescriptor" | "readSigner"> = {}) => {
      const nextOptions = { ...options, ...overrides };
      const next = nextOptions.i9LookupDescriptor === options.i9LookupDescriptor ? initial : executionWorld(nextOptions.i9LookupDescriptor);
      return { descriptor: next.descriptor, ...await executionFor(f, next, nextOptions, false) };
    };
    return { ...f, descriptor: initial.descriptor, ...drivers, ...review, ...faults, restart };
  }

  return { fixture, executionFixture, nextCommandId: world.nextCommandId, close: () => fixtureProfiles.close(), cleanup: async () => {
    while (managers.length) await managers.pop()!.closeAll("worker-stop");
    while (world.openDatabases.length) world.openDatabases.pop()!.close();
    while (world.profiles.length) await world.profiles.pop()!.close();
    while (world.roots.length) { const root = world.roots.pop(); assert.ok(root); rmSync(root, { recursive: true, force: true }); }
  } };
}
