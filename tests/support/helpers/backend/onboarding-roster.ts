import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { ActorIdSchema } from "../../../../src/rules/identity/ids.js";
import type { sessionManagerFor } from "../phase1f-executor-harness.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { buildRunWorkbookSection } from "../../../../src/backend/runs/workbooks.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { encodeEditableWorkbook } from "../../../../src/models/dashboard/workbooks.js";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_GATE_ID } from "../../../../src/models/workflows/onboarding/roster.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { I9CreateRemoteRecord } from "../../../../src/models/systems/i9/create-remote-record.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { readableWorkflowDescriptor } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../../src/workflows/onboarding/workflow.js";
import { createProfileFixtureSet } from "../admission-fixture.js";
import { createCommandKernelTestWorld } from "./command-kernel-harness.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";
import { singleAppliedRunId } from "../../fixtures/operator-command-fixtures.js";
import { testRunService, testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import type { EditableWorkbook } from "../../../../src/models/dashboard/workbooks.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { ProtectedInputBinding } from "../../../../src/models/write-safety/protected-input.js";
import { REFERENCE_CHECK_ID } from "../../../../src/models/processing/workbooks/reference-fields.js";

export function createWorld() {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = I9CreateRemoteRecord;
  const fakeRemote = defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example, launch: { state: "live" } });
  const descriptor = compileWorkflow({ ...onboardingWorkflow, steps: onboardingWorkflow.steps.map(([group, entries]) =>
    [group, entries.map(entry => entry.kind === "transaction" && entry.id === "i9-remote-create"
      ? { ...entry, commitContract: fakeRemote, contracts: entry.contracts.map(contract => contract === I9CreateRemoteRecord ? fakeRemote : contract) }
      : entry)]) }).descriptor;
  const lookup = readableWorkflowDescriptor("i9-lookup");
  assert.ok(lookup);
  bindWorkflowDelegationTargets([descriptor, lookup]);
  const managers: Awaited<ReturnType<typeof sessionManagerFor>>[] = [];
  const fixtureProfiles = createProfileFixtureSet();
  const world = createCommandKernelTestWorld(fixtureProfiles.create);
  return { descriptor, fakeRemote, managers, fixtureProfiles, world };
}

type World = ReturnType<typeof createWorld>;
type RosterOptions = { dryRun?: boolean; mode?: "new-hire" | "rehire"; selectedRow?: boolean | "archive"; second?: "same" | "other" | "conflicting" | "conflicting-worksheet" | "worksheet" | "blank-first-worksheet"; general?: boolean; legalName?: string; livedName?: string; rosterEmail?: string; protectedSubmissionBindings?: readonly ProtectedInputBinding[] };
async function openRoster({ descriptor, world }: World, options: RosterOptions) {
  const h = await world.createHarness(undefined, { descriptors: [descriptor], publishQueued: (run, publication) => {
    assert.ok(publication);
    createTimelineEmitter({ repository: h.database.authority.timelineEvents, clock: h.clock }).emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
  } });
  const profile = world.profiles.at(-1); assert.ok(profile);
  const profilePath = profile.path;
  const repository = h.database.authority.workbooks;
  const library = createWorkbookLibraryService({ repository, clock: h.clock, sync: unexpectedWorkbookSync });
  const key = options.rosterEmail ?? "hire@example.test";
  return { h, profile, profilePath, repository, library, key };
}

type Roster = Awaited<ReturnType<typeof openRoster>>;
function createSheets({ library, repository, key }: Roster, match: "unique" | "missing" | "duplicate", options: RosterOptions) {
  function sheet(id: string, email: string, legalName = options.legalName ?? "Fixture Hire") {
    return { id, name: id, width: ONBOARDING_ROSTER_FIELDS.length, hidden: [], headerRow: 1,
      columnBindings: ONBOARDING_ROSTER_FIELDS.map((fieldId, index) => ({ id: `${id}-${index}`, sourceColumn: index,
        sourceHeader: fieldId, fieldId, basis: "manual" })),
      rows: [{ id: `${id}-header`, cells: ONBOARDING_ROSTER_FIELDS.map(value => ({ value })) },
        { id: `${id}-person`, cells: [email, legalName, options.livedName ?? null, null, null].map(value => ({ value })) },
        ...(match === "duplicate" && id === "people" ? [{ id: "people-second",
          cells: [email, "Second Hire", null, null, null].map(value => ({ value })) }] : [])] };
  }
  const blankFirst = options.second === "blank-first-worksheet";
  const sameWorkbook = options.second === "worksheet" || blankFirst;
  const saved = library.create({ name: "Synthetic.xlsx", themes: [], hasFormulas: false,
    sheets: [sheet("people", match === "missing" ? "other@example.test" : key, blankFirst ? "" : undefined),
      sheet("archive", sameWorkbook || options.second === "conflicting-worksheet" ? key : "other@example.test")] });
  repository.putType({ id: "onboarding-roster", name: "Onboarding roster", keyFieldId: "email", fields: [...ONBOARDING_ROSTER_FIELDS], defaultWorkbookId: null });
  if (options.general !== true) library.operatorOperation(saved.libraryId, "declare-type", { kind: "metadata", expectedVersion: 1,
    metadata: { typeId: "onboarding-roster", sharePoint: null } });
  const second = options.second === undefined || sameWorkbook ? undefined : library.create({ name: "Other roster.xlsx", themes: [], hasFormulas: false,
    sheets: [sheet("people", options.second === "other" ? "elsewhere@example.test" : match === "missing" ? "other@example.test" : key,
      options.second === "conflicting" || options.second === "conflicting-worksheet" ? "Other Hire" : undefined), sheet("archive", "other@example.test")] });
  if (second !== undefined && options.general !== true) library.operatorOperation(second.libraryId, "declare-type", { kind: "metadata", expectedVersion: 1,
    metadata: { typeId: "onboarding-roster", sharePoint: null } });
  return { sameWorkbook, saved, second };
}

function startActions({ h, library, key }: Roster, { sameWorkbook, saved, second }: ReturnType<typeof createSheets>,
  { descriptor, world }: World, options: RosterOptions) {
  const config = h.database.authority.runtimeConfig.get(); assert.ok(config);
  let snapshots = 0;
  const planner = createStartPlanService({ authority: h.database, authorityRead: h.database, clock: h.clock, ids: h.plannerIds,
    descriptors: { resolve: id => id === descriptor.id ? descriptor : undefined }, planTtlMs: 600_000,
    workbooks: { createReferenceCapture: () => { const capture = library.createReferenceCapture(); return value => { snapshots++; return capture(value); }; } }, configFingerprint: config.configFingerprint,
    configSnapshotId: config.configSnapshotId, plannedBy: "local-operator", protectedSubmissionBindings: options.protectedSubmissionBindings });
  const version = library.read(saved.libraryId).version;
  const selection = { entry: 1, libraryId: saved.libraryId,
    sheetId: "people", expectedVersion: version,
    ...(options.selectedRow === true ? { selectedRow: { sheetId: "people", rowId: "people-person" } } : {}) };
  const request = { workflowId: descriptor.id, submissions: [{ email: key, mode: options.mode ?? "new-hire", configuredJobEndDate: "06/30/2027" }],
    dryRun: options.dryRun ?? false, workbookReferences: sameWorkbook ? [selection, { entry: 1, libraryId: selection.libraryId,
      expectedVersion: version, sheetId: "archive",
      ...(options.selectedRow === "archive" ? { selectedRow: { sheetId: "archive", rowId: "archive-person" } } : {}) }] : second === undefined ? [selection]
      : [selection, { entry: 1, libraryId: second.libraryId, sheetId: "people",
        expectedVersion: library.read(second.libraryId).version },
        ...(options.second === "conflicting-worksheet" ? [{ entry: 1, libraryId: selection.libraryId, expectedVersion: version, sheetId: "archive" }] : [])] };
  const plan = (value: unknown = request) => {
    const wire = planner.plan(value), record = h.database.authority.startPlans.get(wire.startPlanId); assert.ok(record); return record;
  };
  const start = (value: unknown = request) => {
    const planned = plan(value); assert.equal(planned.refused.length, 0);
    const result = h.kernel.execute(world.startCommand(planned));
    const run = h.database.authority.runs.get(singleAppliedRunId(result)); assert.ok(run); return run;
  };
  function edit(change: (workbook: EditableWorkbook) => void) {
    const record = library.read(saved.libraryId); assert.ok(record);
    const workbook = structuredClone(record.workbook); change(workbook);
    const receipt = library.operatorOperation(saved.libraryId, randomUUID(), { kind: "save", expectedVersion: record.version,
      workbook: encodeEditableWorkbook(workbook) }); assert.equal(receipt.state, "applied");
  }
  const checkSheet = (name: string, sheetName: string, fields: readonly string[], rows: readonly (readonly (string | Date)[])[]) => {
    const extra = library.create({ name, themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: sheetName, width: fields.length, hidden: [], headerRow: 1,
      columnBindings: fields.map((fieldId, index) => ({ id: `check-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
      rows: [{ id: "header", cells: fields.map(value => ({ value })) }, ...rows.map((cells, index) => ({ id: `row-${String(index)}`, cells: cells.map(value => ({ value })) }))] }] });
    return { entry: 1, typeId: REFERENCE_CHECK_ID, libraryId: extra.libraryId, sheetId: "sheet", expectedVersion: library.read(extra.libraryId).version };
  };

  const withChecks = (picks: readonly ReturnType<typeof checkSheet>[]) => ({ ...request, workbookReferences: [...request.workbookReferences, ...picks] });
  return { selection, request, plan, start, edit, checkSheet, withChecks, snapshots: () => snapshots };
}

function rosterActions({ h, profilePath }: Roster, { descriptor, world }: World) {
  function park(run: RunRecord) {
    const ports = testWorkerPorts(h.database, h.clock, { path: profilePath, descriptor, poolIndex: 1 });
    const worker = h.database.authority.workerSlots.list(descriptor.id).find(value => value.poolIndex === 1); assert.ok(worker);
    const claimed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: worker.workerId });
    assert.equal(claimed.state, "applied"); if (claimed.state !== "applied") throw new Error("claim refused");
    assert.equal(claimed.run.envelope.runId, run.envelope.runId);
    const service = testRunService(h.database, h.clock), now = h.clock.now().toISOString();
    const claim = { workerId: worker.workerId, claimGeneration: claimed.run.claimGeneration };
    for (const state of ["validating", "running"] as const) {
      assert.equal(service.workerTransition({ commandId: randomUUID(), runId: run.envelope.runId, claim,
        lifecycle: { state, workerId: worker.workerId, claimedAt: now, heartbeatAt: now } }).state, "applied");
    }
    const parked = service.workerTransition({ commandId: randomUUID(), runId: run.envelope.runId, claim,
      lifecycle: { state: "parked-gate", gateId: ONBOARDING_ROSTER_GATE_ID, parkedAt: now, resumeAt: ONBOARDING_ROSTER_GATE_ID } });
    assert.equal(parked.state, "applied"); if (parked.state !== "applied") throw new Error("park refused");
    return parked.run;
  }
  const section = (run: RunRecord) => {
    const current = h.database.authority.runs.get(run.envelope.runId); assert.ok(current);
    return buildRunWorkbookSection(h.database.authority, current);
  };
  const choice = (run: RunRecord, index = 0) => {
    const resolution = section(run).referenceChoices?.[0]?.resolution;
    assert.ok(resolution?.state === "available");
    const candidate = resolution.candidates[index]; assert.ok(candidate);
    return CommandRequestSchema.parse({ commandId: world.nextCommandId(), requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "run-detail", family: "run", type: "resolve-workbook-reference-row",
      target: resolution.target, payload: { sheetId: candidate.sheetId, rowId: candidate.rowId,
        ...(candidate.referenceDigest === undefined || candidate.workbookVersion === undefined ? {}
          : { referenceDigest: candidate.referenceDigest, workbookVersion: candidate.workbookVersion }) } });
  };
  return { park, section, choice };
}

export async function openOnboarding(state: World, match: "unique" | "missing" | "duplicate" = "duplicate", options: RosterOptions = {}) {
  const roster = await openRoster(state, options);
  const { h, profile, profilePath, key, library, repository } = roster;
  const sheets = createSheets(roster, match, options);
  return { ...h, profile, profilePath, key, library, repository, id: sheets.saved.libraryId, secondId: sheets.second?.libraryId,
    ...startActions(roster, sheets, state, options), ...rosterActions(roster, state) };
}
