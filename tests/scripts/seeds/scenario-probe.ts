import assert from "node:assert/strict";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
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

const emptyReadback = { loginCleared: null, saves: null, rosterEvents: [], rows: [], workbooks: [], messages: [], notices: [], search: [], referenceGate: null, rosterChoices: [], lookupFields: [],
  environment: { kind: "installed" as const, profile: "development" as const } };

async function readDashboard(directory: string) {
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
      let loginCleared: boolean, saves: number, rosterEvents: string[];
      try {
        saves = storeSaves(join(profile.stateRoot, "state.db"));
        rosterEvents = onboardingEvents(profile);
        loginCleared = withOperationProof(() => {
          const { entries } = createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }).read();
          return entries.ucpathUserId === undefined && entries.ucpathPassword === undefined;
        });
      } finally { profile.release(); }
      const app = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
        backendPortOverride: 0, frontendPortOverride: 0, env: {}, clock, loopDelay: false,
        preflightRunnerFactory: healthyRuntimePreflightRunners, onboardingDuo: syntheticOnboardingDuo(),
        shutdownBackup: async () => {},
        workerProcess: { spawn() { throw new Error("scenario tried to start a worker"); } } });
      try {
        const origin = `http://127.0.0.1:${String(app.port)}`;
        return { ...await readProfile(origin, profileId), loginCleared, saves, rosterEvents };
      } finally { await app.stop(); }
    } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

if (isDirectExecution(import.meta.url)) {
  const [name, directory] = process.argv.slice(2);
  const seed = Object.entries(seedScenarios).find(([key]) => key === name)?.[1];
  if (seed === undefined || directory === undefined) throw new Error("scenario probe requires a scenario and directory");
  await seed(name, directory, now);
  const marker = readFileSync(join(directory, SEEDED_FOLDER_MARKERS.store), "utf8");
  const { rows, workbooks, messages, notices, environment, search, referenceGate, rosterChoices, rosterEvents, lookupFields, loginCleared, saves } = await readDashboard(directory);
  process.stdout.write(`scenario-result ${JSON.stringify({
    rows: rows.map(({ runId, workflowId, status, displayName }) => ({ runId, workflowId, status, displayName })),
    workbooks: workbooks.map(book => book.name),
    messageKinds: messages.map(row => row.kind),
    notices, marker, environment, search, referenceGate, rosterChoices, rosterEvents, lookupFields, loginCleared, saves,
  })}\n`);
}
