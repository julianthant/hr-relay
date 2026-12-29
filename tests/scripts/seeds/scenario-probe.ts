import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { lookupOnlyPeople } from "../../../scripts/seeds/everyday-runs.js";
import { INTERACTIVE_WORKFLOW, refuseInteractiveRequest } from "../../../scripts/seeds/interactive-requests.js";
import { seedScenarios } from "../../../scripts/seeds/scenarios.js";
import { syntheticOnboardingDuo } from "../../support/helpers/fixture-onboarding.js";
import { isDirectExecution } from "../../../scripts/test/scope-files.js";
import { composeDashboardApplication } from "../../../src/backend/app/composition/dashboard/compose.js";
import { SEEDED_FOLDER_MARKERS } from "../../../src/backend/app/config/launch-workspace.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { readTimelineRecords } from "../../../src/backend/storage/events/timeline-reader.js";
import { openTimelineLogReader } from "../../../src/backend/storage/sqlite/profile-local-databases.js";
import { withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../support/fixtures/preflight-seams.js";
export const scenarioProbePath = fileURLToPath(import.meta.url);

const phases = [
  "seed-return", "profile-readback", "roster-refusals", "resume", "control-readback",
  "stale-rename", "stale-rename-readback", "stale-cancel", "stale-cancel-readback",
  "mixed-control-first", "mixed-roster-first", "mixed-missing", "rename", "rename-readback",
  "cancellation", "final-readback", "shutdown", "emission",
] as const;

function completed(phase: typeof phases[number]) {
  process.stdout.write(`scenario-phase ${phase}\n`);
}

export function probeFailure(interactive: boolean, child: { exitCode: number | null; killed: boolean; signalCode: NodeJS.Signals | null }, error: unknown) {
  const stdout = typeof error === "object" && error !== null && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
  const lines = stdout.split("\n").slice(0, -1);
  const last = lines.reverse().find(line => phases.some(phase => line === `scenario-phase ${phase}`));
  const phase = last?.slice("scenario-phase ".length) ?? "none";
  const mode = interactive ? "Interactive" : "Ordinary";
  return new Error(`${mode} probe failed: exitCode=${String(child.exitCode)} killed=${String(child.killed)} signal=${String(child.signalCode)} lastCompleted=${phase}`);
}

const now = new Date("2026-11-24T20:00:00.000Z");

async function readProfile(origin: string, profileId: string) {
  const client = createDashboardClient({ baseUrl: origin });
  const state = await client.readProfileSession();
  assert.ok(state.state === "active" && state.profileId === profileId);
  assert.equal(state.duoState, "not-set-up");
  assert.deepEqual(state.account, {});
  const day = await client.dashboardDay(searchPartitionDay(now));
  const workbooks = await client.workbookCatalog();
  assert.ok(client.assistantHistory !== undefined && client.assistantConversation !== undefined);
  const { selectedId } = await client.assistantHistory();
  const messages = selectedId === null ? [] : (await client.assistantConversation(selectedId)).messages;
  const notices = await client.notificationSnapshot();
  const environment = await client.environment();
  const found = await client.searchRuns({ q: "Morgan", scope: "subject", facets: { workflow: "person-lookup" }, limit: 20 });
  const search = found.results.map(result => ({
    runId: result.runId, workflowId: result.workflowId, dryRun: result.dryRun,
    subject: result.metadata.subject.state === "available" ? result.metadata.subject.value : "",
  }));
  const rows = day.queueSurfaces;
  const casey = rows.find(row => row.workflowId === "person-lookup" && row.status === "awaiting-approval"
    && row.displayName.state === "present" && row.displayName.value === "Synthetic Casey");
  const referenceGate = casey === undefined ? null : (await client.runDetail(casey.runId)).gate;
  const robin = rows.find(row => row.workflowId === "onboarding" && row.displayName.state === "present" && row.displayName.value === "Synthetic Robin");
  const roster = robin === undefined ? undefined : await client.runSection(robin.runId, "workbook-writes");
  assert.ok(roster === undefined || roster.section === "workbook-writes");
  const rosterChoices = (roster?.payload.referenceChoices ?? []).map(({ reason, resolution }) => ({ status: robin?.status, reason,
    rows: resolution.state === "available" ? resolution.candidates.map(candidate => candidate.label) : [] }));
  const lookup = rows.find(row => row.workflowId === "person-lookup" && row.status === "done");
  const logs = lookup === undefined ? null : await client.runSection(lookup.runId, "logs");
  assert.ok(logs === null || logs.section === "logs");
  const lookupFields = (logs?.payload.rows ?? []).flatMap(row => row.kind === "observed" ? row.displayFields ?? [] : [])
    .flatMap(field => "value" in field ? [{ label: field.label, value: field.value }] : []);
  return { rows, workbooks, messages, notices, environment, search, referenceGate, rosterChoices, lookupFields };
}

function storeSaves(path: string): number {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database.prepare("SELECT authority_generation AS saves FROM database_states WHERE id=1").get();
    assert.ok(typeof row?.saves === "number");
    return row.saves;
  } finally { database.close(); }
}

function onboardingEvents({ stateRoot, profileBinding }: Readonly<{ stateRoot: string; profileBinding: Parameters<typeof openTimelineLogReader>[1] }>): string[] {
  const log = openTimelineLogReader(stateRoot, profileBinding, 500);
  try {
    return readTimelineRecords(log).records.filter(record => record.workflow === "onboarding")
      .map(({ payload }) => payload.kind === "span" ? payload.event.t : payload.kind);
  } finally { log.close(); }
}

function mutationRecords(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return ["runs", "gate_results", "run_checkpoints", "write_intents", "worker_slots", "worker_pools", "commands", "command_audits"]
      .map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  } finally { database.close(); }
}

const envelope = () => ({ commandId: randomUUID(), requestedAt: now.toISOString(), requestedBy: "local-operator", source: "dashboard" });

async function exerciseLookupControls(client: ReturnType<typeof createDashboardClient>, path: string) {
  const plan = await client.submitStartPlan({ workflowId: "person-lookup", submissions: [{ emplId: lookupOnlyPeople.guest[1] }], dryRun: false,
    browserMode: "headless", captureBrowserScreenshots: false });
  assert.deepEqual(plan.refused, []);
  const started = await client.executeCommand({ ...envelope(), family: "start", type: "start-run",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  assert.equal(started.state, "applied");
  assert.ok(started.state === "applied");
  const control = started.affectedTargets.find(row => row.family === "run");
  assert.ok(control?.family === "run");
  for (const type of ["pause", "resume"] as const) {
    const current = await client.runDetail(control.runId);
    const result = await client.executeCommand({ ...envelope(), family: "run", type,
      target: { runId: control.runId, expectedVersion: current.rowRevision } });
    assert.equal(result.state, "applied");
  }
  completed("resume");
  const controlDetail = await client.runDetail(control.runId);
  completed("control-readback");
  const controlTarget = { runId: control.runId, expectedVersion: controlDetail.rowRevision };
  for (const type of ["rename", "cancel"] as const) {
    const staleBefore = mutationRecords(path);
    const stale = await client.executeCommand({ ...envelope(), family: "run", type,
      target: { ...controlTarget, expectedVersion: controlTarget.expectedVersion - 1 },
      ...(type === "rename" ? { payload: { displayName: "Stale lookup" } } : {}) });
    assert.equal(stale.state, "conflict");
    completed(`stale-${type}`);
    assert.deepEqual(mutationRecords(path).slice(0, 6), staleBefore.slice(0, 6));
    assert.deepEqual(await client.runDetail(control.runId), controlDetail);
    completed(`stale-${type}-readback`);
  }
  return { control, controlDetail, controlTarget };
}

async function checkRosterRefusals(origin: string, path: string, spawns: () => number) {
  const client = createDashboardClient({ baseUrl: origin });
  await client.readProfileSession();
  const rows = (await client.dashboardDay(searchPartitionDay(now))).queueSurfaces;
  const roster = rows.find(row => row.workflowId === "onboarding" && row.status === "awaiting-approval");
  assert.ok(roster);
  const detail = await client.runDetail(roster.runId);
  const target = { runId: roster.runId, expectedVersion: detail.rowRevision };
  const before = mutationRecords(path);
  for (const type of ["rename", "cancel"] as const) {
    const result = await client.executeCommand({ ...envelope(), family: "run", type, target,
      ...(type === "rename" ? { payload: { displayName: "Changed roster" } } : {}) });
    assert.equal(result.state, "rejected");
    assert.ok(result.state === "rejected" && result.code === "SAMPLE_RUN_REFUSED");
    assert.deepEqual(mutationRecords(path), before);
    assert.deepEqual(await client.runDetail(roster.runId), detail);
    assert.equal(spawns(), 0);
  }
  const missing = await client.executeCommand({ ...envelope(), family: "run", type: "cancel",
    target: { runId: randomUUID(), expectedVersion: 1 } });
  assert.ok(missing.state === "rejected" && missing.code === "SAMPLE_RUN_REFUSED");
  assert.deepEqual(mutationRecords(path), before);
  assert.equal(spawns(), 0);
  return { client, roster, detail, target };
}

async function interactiveJourney(origin: string, path: string, spawns: () => number) {
  const { client, roster, detail, target } = await checkRosterRefusals(origin, path, spawns);
  completed("roster-refusals");
  const { control, controlDetail, controlTarget } = await exerciseLookupControls(client, path);
  const mixedBefore = mutationRecords(path);
  const spawnCount = spawns();
  for (const [phase, targets] of [
    ["mixed-control-first", [controlTarget, target]],
    ["mixed-roster-first", [target, controlTarget]],
    ["mixed-missing", [controlTarget, { runId: randomUUID(), expectedVersion: 1 }]],
  ] as const) {
    await assert.rejects(client.executeBulkCommand({ ...envelope(), family: "run", type: "cancel",
      bulkCommandId: randomUUID(), targets, mode: "best-effort" }), /Sample run: nothing runs/u);
    assert.deepEqual(mutationRecords(path), mixedBefore);
    assert.equal(spawns(), spawnCount);
    completed(phase);
  }
  const renamed = await client.executeCommand({ ...envelope(), family: "run", type: "rename", target: controlTarget,
    payload: { displayName: "Operator lookup" } });
  assert.equal(renamed.state, "applied");
  completed("rename");
  const changed = await client.runDetail(control.runId);
  assert.ok(changed.rowRevision > controlDetail.rowRevision);
  completed("rename-readback");
  const cancelled = await client.executeBulkCommand({ ...envelope(), family: "run", type: "cancel", bulkCommandId: randomUUID(),
    targets: [{ runId: control.runId, expectedVersion: changed.rowRevision }], mode: "best-effort" });
  assert.equal(cancelled.state, "vector");
  assert.ok(cancelled.state === "vector" && cancelled.results.every(result => result.outcome === "applied"));
  completed("cancellation");
  assert.deepEqual(await client.runDetail(roster.runId), detail);
  completed("final-readback");
  return true;
}

const emptyReadback = { interactiveIsolation: false, loginCleared: null, saves: null, rosterEvents: [], rows: [], workbooks: [], messages: [],
  notices: [], search: [], referenceGate: null, rosterChoices: [], lookupFields: [],
  environment: { kind: "installed" as const, profile: "development" as const } };

async function readDashboard(directory: string, interactive: boolean) {
  if (lstatSync(join(directory, ".tracker"), { throwIfNoEntry: false }) === undefined) return emptyReadback;
  const clock = manualClock(now);
  const lifetime = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = acquireEntrypointAdmission(directory, "exclusive", lifetime);
    try {
      const { activeProfileId: profileId, profiles } = machine.readProfileRegistry();
      if (profiles.length === 0 && profileId === null) return emptyReadback;
      if (profiles.length !== 1 || profileId === null) throw new Error("scenario has no unique active workspace");
      const [row] = profiles;
      assert.ok(row?.registration.workspace && row.profileId === profileId);
      assert.equal(row.registration.credentialRevision, 1);
      assert.equal(row.registration.onboardingCompletion, undefined);
      assert.deepEqual(machine.machine.readProfileOperations(), []);
      const profile = machine.profiles.admitProfile(profileId);
      const statePath = join(profile.stateRoot, "state.db");
      let loginCleared: boolean, saves: number, rosterEvents: string[];
      try {
        saves = storeSaves(join(profile.stateRoot, "state.db"));
        rosterEvents = onboardingEvents(profile);
        loginCleared = withOperationProof(() => {
          const { entries } = createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }).read();
          return entries.ucpathUserId === undefined && entries.ucpathPassword === undefined;
        });
      } finally { profile.release(); }
      let spawnAttempts = 0;
      const app = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
        backendPortOverride: 0, frontendPortOverride: 0, env: {}, clock, loopDelay: false,
        ...(interactive ? { interactive: { scenario: "everyday" as const, workflowId: INTERACTIVE_WORKFLOW, refuse: refuseInteractiveRequest } } : {}),
        preflightRunnerFactory: healthyRuntimePreflightRunners, onboardingDuo: syntheticOnboardingDuo(),
        shutdownBackup: async () => {},
        workerProcess: { spawn() {
          spawnAttempts += 1;
          throw new Error("scenario tried to start a worker");
        } } });
      try {
        const origin = `http://127.0.0.1:${String(app.port)}`;
        const readback = await readProfile(origin, profileId);
        completed("profile-readback");
        const interactiveIsolation = interactive ? await interactiveJourney(origin, statePath, () => spawnAttempts) : false;
        return { ...readback, loginCleared, saves, rosterEvents, interactiveIsolation };
      } finally { await app.stop(); }
    } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

if (isDirectExecution(import.meta.url)) {
  const [name, directory, mode] = process.argv.slice(2);
  const seed = Object.entries(seedScenarios).find(([key]) => key === name)?.[1];
  if (seed === undefined || directory === undefined) throw new Error("scenario probe requires a scenario and directory");
  await seed(name, directory, now);
  completed("seed-return");
  const marker = readFileSync(join(directory, SEEDED_FOLDER_MARKERS.store), "utf8");
  const { rows, workbooks, messages, notices, environment, search, referenceGate, rosterChoices, rosterEvents,
    lookupFields, loginCleared, saves, interactiveIsolation } = await readDashboard(directory, mode === "interactive");
  completed("shutdown");
  process.stdout.write(`scenario-result ${JSON.stringify({
    rows: rows.map(({ runId, workflowId, status, displayName }) => ({ runId, workflowId, status, displayName })),
    workbooks: workbooks.map(book => book.name),
    messageKinds: messages.map(row => row.kind),
    notices, marker, environment, search, referenceGate, rosterChoices, rosterEvents, lookupFields, loginCleared, saves, interactiveIsolation,
  })}\n`);
  completed("emission");
}
