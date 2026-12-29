import { WORKFLOW_MODULES } from "../../src/backend/app/registries/workflow-registry.js";
import { resolveConfigWithProvenance, type AdmittedRuntimeStoragePair } from "../../src/backend/app/config/resolve.js";
import { createCommandKernel, type CommandKernel } from "../../src/backend/runs/commands/command-kernel.js";
import { runQueuedSpanEvent } from "../../src/backend/runs/commands/run-queued-span.js";
import { createStartPlanService } from "../../src/backend/runs/commands/start-plan-service.js";
import { requireLifecycleApplied, RunRecordService } from "../../src/backend/runs/lifecycle/run-record-service.js";
import { readBootSettings } from "../../src/backend/runtime/settings/settings-runtime.js";
import { createTimelineEmitter } from "../../src/backend/storage/events/timeline-emitter.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { createWorkbookLibraryService, type WorkbookLibraryService } from "../../src/backend/workbooks/workbook-library-service.js";
import { hostConfigFacts } from "../../src/models/config/host-display.js";
import type { RunRecord } from "../../src/models/run/record.js";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_GATE_ID } from "../../src/models/workflows/onboarding/roster.js";
import { systemIdFactory as ids } from "../../src/rules/identity/identifiers.js";
import { ActorIdSchema, LOCAL_OPERATOR_ACTOR_ID as requestedBy } from "../../src/rules/identity/ids.js";
import { capturedInstantClock, type Clock } from "../../src/rules/time/clock.js";
import { demoPeople } from "./everyday-runs.js";
import { withSeedLogs } from "./seed-profile.js";

type RosterField = (typeof ONBOARDING_ROSTER_FIELDS)[number];
type RosterRow = Readonly<Record<RosterField, string | null>>;
type Context = Readonly<{ database: AuthorityDatabase; clock: Clock; library: WorkbookLibraryService }>;

const workflowId = "onboarding", typeId = "onboarding-roster", sheetId = "hires";
const hire = { displayName: "Synthetic Robin", email: "robin.synthetic@example.test", livedName: "Rob" };
const rosters = [
  { name: "Sample Onboarding Roster A.xlsx", fullName: "Robin", row: 12 },
  { name: "Sample Onboarding Roster B.xlsx", fullName: "Robyn", row: 8 },
] as const;
const columns: readonly (readonly [field: RosterField, header: string])[] = [
  ["fullName", "Legal name"], ["livedName", "Lived name"], ["eid", "EID"], ["email", "Email"], ["transactionNumber", "Transaction number"]];

const refuse = (): never => { throw new Error("seed-roster-choice-unexpected-effect"); };
const descriptors = { resolve: (id: string) => WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };

function rosterRows({ fullName, row }: (typeof rosters)[number]): readonly RosterRow[] {
  const others = demoPeople.slice(0, row - 2).map(([name, eid, email]): RosterRow =>
    ({ fullName: name, livedName: null, eid, email, transactionNumber: null }));
  if (others.length !== row - 2) throw new Error("seed-roster-choice-people-missing");
  return [...others, { fullName, livedName: hire.livedName, eid: null, email: hire.email, transactionNumber: null }];
}

function saveRoster(library: WorkbookLibraryService, roster: (typeof rosters)[number]) {
  const values = [columns.map(([, header]) => header), ...rosterRows(roster).map(row => columns.map(([field]) => row[field]))];
  const { libraryId } = library.create({ name: roster.name, themes: [], hasFormulas: false, sheets: [{
    id: sheetId, name: "Hires", width: columns.length, hidden: [], headerRow: 1,
    columnBindings: columns.map(([fieldId, sourceHeader], sourceColumn) => ({ id: `${sheetId}-${fieldId}`, sourceColumn, sourceHeader, fieldId, basis: "manual" })),
    rows: values.map((cells, index) => ({ id: `row-${String(index + 1)}`, cells: cells.map(value => ({ value })) })),
  }] });
  library.operatorOperation(libraryId, ids.uuid(), { kind: "metadata", expectedVersion: 1, metadata: { typeId, sharePoint: null } });
  return { entry: 1, libraryId, sheetId, expectedVersion: library.read(libraryId).version };
}

function activeConfig({ database, clock }: Context, storage: AdmittedRuntimeStoragePair) {
  const active = database.authority.runtimeConfig.get();
  if (active !== undefined) return active;
  const { settings, revision } = readBootSettings(database.authority);
  const { config, fingerprint, preferences, preferencesFingerprint, provenance } = resolveConfigWithProvenance(settings, hostConfigFacts(process.env), clock, storage);
  return database.authority.runtimeConfig.initialize({ configSnapshotId: ids.uuid(), revision, fingerprint, capturedAt: clock.now().toISOString(),
    capturedBy: requestedBy, config, preferences, preferencesFingerprint, provenance });
}

type ActiveConfig = ReturnType<typeof activeConfig>;

function runCommands({ database, clock }: Context, { configFingerprint, configSnapshotId }: ActiveConfig) {
  const lifecycle = new RunRecordService({ database, clock, ids, resolveDescriptor: descriptors.resolve, publishQueued: (run, publication) => {
    if (publication === undefined) throw new Error("seed-roster-choice-publication-missing");
    createTimelineEmitter({ repository: database.authority.timelineEvents, clock })
      .emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
  } });
  const kernel = createCommandKernel({ authority: database, lifecycle, clock, ids, descriptors, appVersion: "0.1.0",
    configIdentity: { configFingerprint, configSnapshotId }, writeResolution: { recheck: refuse, resolveAbsent: refuse },
    workerRuntime: { pool: { admit: refuse, start: refuse, stop: refuse, ensure: refuse, remove: refuse,
      assertMember: refuse, checkParkedWrite: refuse, direct: refuse, browser: refuse } } });
  return { lifecycle, kernel };
}

function appliedRun({ database }: Context, result: ReturnType<CommandKernel["execute"]>): RunRecord {
  const target = result.state === "applied" ? result.affectedTargets.find(entry => entry.family === "run") : undefined;
  const run = target?.family === "run" ? database.authority.runs.get(target.runId) : undefined;
  if (run === undefined) throw new Error(`seed-roster-choice-command-${result.state}`);
  return run;
}

function startNamedRun(context: Context, { configFingerprint, configSnapshotId }: ActiveConfig, kernel: CommandKernel): RunRecord {
  const { database, clock, library } = context;
  library.putType({ id: typeId, name: "Onboarding roster", keyFieldId: "email", fields: [...ONBOARDING_ROSTER_FIELDS], defaultWorkbookId: null });
  const workbookReferences = rosters.map(roster => saveRoster(library, roster));
  const plan = createStartPlanService({ authority: database, authorityRead: database, clock, ids, descriptors, workbooks: library,
    planTtlMs: 600_000, configFingerprint, configSnapshotId, plannedBy: requestedBy,
  }).plan({ workflowId, submissions: [{ email: hire.email, mode: "new-hire", configuredJobEndDate: "06/30/2027" }], dryRun: true, workbookReferences });
  if (plan.planned.length !== 1) throw new Error("seed-roster-choice-plan-refused");
  const command = () => ({ commandId: ids.uuid(), requestedAt: clock.now().toISOString(), requestedBy, source: "dashboard" });
  const started = appliedRun(context, kernel.execute({ ...command(), family: "start", type: "start-run",
    target: { workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }));
  return appliedRun(context, kernel.execute({ ...command(), family: "run", type: "rename",
    target: { runId: started.envelope.runId, expectedVersion: started.version }, payload: { displayName: hire.displayName } }));
}

function parkAtRosterChoice({ database, clock }: Context, active: ActiveConfig, lifecycle: RunRecordService, queued: RunRecord): RunRecord {
  const { workerPools, workerSlots } = database.authority, now = clock.now().toISOString();
  const pool = workerPools.plan({ workflow: workflowId, expectedVersion: 0, desiredWorkers: 1, requestedBy, now });
  if (pool.state !== "applied") throw new Error("seed-roster-choice-worker-pool-present");
  const { workerId } = workerSlots.allocate({ workflow: workflowId, poolIndex: 1, now });
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  const claimed = requireLifecycleApplied(lifecycle.claimNext({ commandId: ids.uuid(), workflow: workflowId, workerId,
    runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } }));
  const { runId } = queued.envelope;
  if (claimed.envelope.runId !== runId) throw new Error("seed-roster-choice-claimed-another-run");
  const claim = { workerId, claimGeneration: claimed.claimGeneration };
  for (const state of ["validating", "running"] as const) {
    requireLifecycleApplied(lifecycle.workerTransition({ commandId: ids.uuid(), runId, claim, lifecycle: { state, workerId, claimedAt: now, heartbeatAt: now } }));
  }
  const parked = requireLifecycleApplied(lifecycle.workerTransition({ commandId: ids.uuid(), runId, claim,
    lifecycle: { state: "parked-gate", gateId: ONBOARDING_ROSTER_GATE_ID, parkedAt: now, resumeAt: ONBOARDING_ROSTER_GATE_ID } }));
  workerPools.retireMember({ workerId, requestedBy, now });
  return parked;
}

export function seedRosterChoice(database: AuthorityDatabase, { now, storage }: Readonly<{ now: Date; storage: AdmittedRuntimeStoragePair }>): RunRecord {
  const clock = capturedInstantClock(now.toISOString());
  const library = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: { withDownload: refuse } });
  const context = { database, clock, library };
  return withSeedLogs(database, storage.stateRoot, () => database.withAuthorityTransaction(() => {
    const active = activeConfig(context, storage), { lifecycle, kernel } = runCommands(context, active);
    return parkAtRosterChoice(context, active, lifecycle, startNamedRun(context, active, kernel));
  }));
}
