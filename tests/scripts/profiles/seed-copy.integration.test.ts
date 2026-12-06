import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { composeDashboardApplication, composeDashboardRuntime } from "../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../src/backend/app/composition/profile-runtime.js";
import { docsDemoTemporaryRoot } from "../../../src/backend/app/config/demo-profile.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { CHILD_ONLY_WORKFLOW_MODULES, READABLE_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { queryActivitySummaries } from "../../../src/backend/runs/queries/activity-summaries.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createProfileVerifiers } from "../../../src/backend/storage/configuration/verifier-store.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { importIsolatedProfileData } from "../../../src/backend/storage/maintenance/isolated-library-import.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { historyArchivePath } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { openReadOnlyDatabase } from "../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { timelineEventFromRow } from "../../../src/backend/storage/sqlite/timeline-repository.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { createDashboardClient, createRowStore } from "../../../src/dashboard/client/index.js";
import { RunStateChips } from "../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { runPanelSnapshot } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { NEEDS_DUO_LABEL, isNeedsDuo, isStarting, queueBatches } from "../../../src/dashboard/surfaces/queue/queue-model.js";
import { launchWorkflows } from "../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { createSessionPreviewPort } from "../../../src/dashboard/surfaces/sessions/session-preview-command-model.js";
import { sessionWorkerAuthorityKey, sessionsFromDay } from "../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { parseWorkflows } from "../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { projectRunTimeline } from "../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes, workflowProjections } from "../../../src/workflow-kit/workflow.js";
import workflowSources from "../../../config/dashboard-workflow-sources.json" with { type: "json" };
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../src/models/config/dashboard-workflow-sources.js";
import { RUN_PANEL_BATCH_LIMIT } from "../../../src/models/dashboard/run-panel-batch.js";
import { NotificationTriggerSchema } from "../../../src/models/notifications/notifications.js";
import type { ProfileDatabaseBinding } from "../../../src/models/profiles/profile.js";
import { ProfileRegistryDocumentSchema } from "../../../src/models/profiles/profile.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { canonicalInputSamples } from "../../../src/models/workflow/canonical-input.js";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../../../src/models/workflows/person-lookup/input.js";
import { WorkStudyCanonicalInput } from "../../../src/models/workflows/work-study/input.js";
import { manualClock, type Clock } from "../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, NOTIFICATION } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../support/fixtures/preflight-seams.js";
import { runRecordOf } from "../../support/helpers/backend/dashboard-harness.js";
import { createBoundProfileFixture, syntheticOnboardingDuo } from "../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture, readyPublicSignUp } from "../../support/helpers/backend/public-profile-shell.js";
import { credentialKeychainTestEnvironment, FakeKeyringEntry } from "../../support/helpers/credential-keychain-fake.js";
import { boundProfileCredentials } from "../../support/helpers/synthetic-database-admission.js";
import { createBackupFixtures } from "../../support/helpers/storage/backup-fixtures.js";
import { inspectTrackedFile } from "../../../scripts/verify/privacy.js";

const entry = fileURLToPath(new URL("../../../scripts/profiles/seed-copy.ts", import.meta.url));
const cleanups: (() => void | Promise<void>)[] = [];
const sources = WorkflowSourcePolicySchema.parse(workflowSources);
const servedModules = WORKFLOW_MODULES.filter(({ descriptor }) => servesWorkflowRuns(sources[descriptor.id]));
const hasBrowsers = (workflowId: string) => WORKFLOW_MODULES.some(({ descriptor }) => descriptor.id === workflowId && workflowProjections(descriptor).systems.length > 0);
const fixtureInstant = "2026-11-24T20:00:00.000Z";
afterEach(async () => { try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); } finally { vi.unstubAllGlobals(); } });

it("allows normal signup on an unmarked installation even with a demo flag", async () => {
  const { root, lifetime, machine } = await publicProfileShellFixture();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => lifetime.close(), () => machine.release());
  const app = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    repoRoot: root, backendPortOverride: 0, frontendPortOverride: 0, env: { RELAY_DOCS_DEMO: "1" }, onboardingDuo: syntheticOnboardingDuo(),
    preflightRunnerFactory: healthyRuntimePreflightRunners });
  cleanups.push(() => app.stop());
  const origin = `http://127.0.0.1:${app.port}`;
  const { finish } = await readyPublicSignUp(origin);
  expect((await finish()).status).toBe(200);
});

it("refreshes and serves the standalone demo with privacy-safe data and read-only routes", async () => {
  const temporary = realpathSync(mkdtempSync(join(docsDemoTemporaryRoot(), "relay-docs-test-")));
  cleanups.push(() => rmSync(temporary, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("../../../scripts/profiles/demo-profile.ts", import.meta.url));
  const env = { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary };
  const seed = () => {
    const result = spawnSync(process.execPath, ["--conditions=development", "--import", "tsx", entry, "seed"], {
      env, encoding: "utf8", timeout: 50_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const workspace = join(temporary, "relay-docs-demo", "Relay-development");
    const machine = join(workspace, rebuildRuntimeIsolation.stateRoot);
    const registry = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(join(machine, "machine", "profiles.json"), "utf8")));
    expect(registry.profiles).toHaveLength(1);
    expect(registry.profiles[0]).toMatchObject({ firstName: "Sam", lastName: "Sample", relayEmail: "sam.sample@example.test" });
    expect(registry.activeProfileId).toBe(registry.profiles[0]?.profileId);
    assert.ok(registry.profiles[0]);
    return { machine, profileId: registry.profiles[0].profileId, installationId: registry.installationId, epoch: registry.sessionGeneration };
  };
  const first = seed();
  expect(seed()).toEqual(first);
  const profile = join(first.machine, "profiles", first.profileId);
  await expectDemoDashboard(entry, env, first);
  using store = new DatabaseSync(join(profile, "state.db"), { readOnly: true });
  using history = new DatabaseSync(historyArchivePath(profile), { readOnly: true });
  expect(store.prepare("SELECT count(*) AS total FROM workbook_library").get()?.total).toBe(7);
  expect(store.prepare("SELECT count(*) AS total FROM assistant_proposals WHERE state='open'").get()?.total).toBe(1);
  expect(store.prepare("SELECT count(*) AS total FROM settings_snapshots").get()?.total).toBeGreaterThan(0);
  expect(store.prepare("SELECT count(*) AS total FROM runs").get()?.total).toBe(0);
  expect(history.prepare("SELECT count(*) AS total FROM runs").get()?.total).toBeGreaterThan(30);
  expect(history.prepare("SELECT count(*) AS total FROM timeline_events").get()?.total).toBeGreaterThan(100);
  expect(history.prepare("SELECT count(*) AS total FROM notifications").get()?.total).toBeGreaterThan(0);
  const databases = readdirSync(profile, { encoding: "utf8", recursive: true }).filter(path => /\.(?:db|sqlite)$/u.test(path));
  for (const path of databases) {
    using db = new DatabaseSync(join(profile, path), { readOnly: true });
    const scanPath = path.endsWith("imported-history.sqlite") ? "tests/scripts/profiles/generated-demo-history.txt" : "tests/scripts/profiles/generated-demo-settings.txt";
    for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
      const table = String(row.name);
      const entries = db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all();
      for (const entry of entries) {
        const text = [JSON.stringify(entry), ...Object.values(entry).filter(value => typeof value === "string")].join("\n");
        const rules = inspectTrackedFile(scanPath, Buffer.from(text)).map(finding => finding.rule);
        expect(rules, table).toEqual([]);
      }
    }
  }
}, 120_000);

async function expectDemoDashboard(entry: string, env: NodeJS.ProcessEnv,
  identity: { machine: string; installationId: string; profileId: string; epoch: number }) {
  const origin = `http://127.0.0.1:${runtimeProfiles.development.backendPort}`;
  const { machine, ...binding } = identity;
  const proof = createProfileVerifiers(machine).issueResumeProof({ ...binding, origin });
  const backend = spawn(process.execPath, ["--conditions=development", "--import", "tsx", entry, "--owned-backend", "development"],
    { env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const closed = once(backend, "close");
  const stop = async () => {
    if (backend.exitCode === null && backend.signalCode === null) backend.kill("SIGTERM");
    await closed;
  };
  cleanups.push(stop);
  expect(await Promise.race([once(backend, "message"), closed.then(() => { throw new Error("demo dashboard exited before ready"); })]))
    .toEqual([{ type: "hrauto-dashboard-ready" }]);
  let session = "";
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
    const headers = new Headers(init?.headers);
    if (new URL(url).pathname === "/api/v1/profile/resume") headers.set("x-relay-resume", proof);
    const response = await fetch(url, { ...init, headers });
    session = response.headers.get("x-relay-session") ?? session;
    return response;
  } });
  expect(await client.resumeProfile()).toMatchObject({ state: "active", account: { name: "Sam Sample", username: "sam.sample@example.test" } });
  const { queueSurfaces } = await client.dashboardDay(searchPartitionDay(new Date()));
  for (const { descriptor } of servedModules) {
    const rows = queueSurfaces.filter(row => row.workflowId === descriptor.id);
    expect(rows.map(row => row.status), descriptor.id).toEqual(expect.arrayContaining(["done", "failed"]));
    const done = rows.find(row => row.status === "done");
    assert.ok(done, descriptor.id);
    const [panel] = await client.runPanels([done.runId]);
    assert.ok(panel, descriptor.id);
    expect(projectRunLogs(runPanelSnapshot(done, panel), client).steps.length, descriptor.id).toBeGreaterThan(0);
  }
  expect((await client.notificationSnapshot()).length).toBeGreaterThan(0);
  expect((await client.workbookCatalog()).map(book => [book.name, book.state.pinned, book.state.origin.kind, book.state.tags.length])).toEqual(expect.arrayContaining([["Sample Work Study Roster.xlsx", true, "local", 2], ["Sample Person Lookup Results.xlsx", false, "workflow", 0]]));
  assert.ok(typeof client.assistantHistory === "function" && typeof client.assistantConversation === "function");
  const { selectedId, needsYou } = await client.assistantHistory();
  assert.ok(selectedId && needsYou === 1);
  expect((await client.assistantConversation(selectedId)).messages.map(row => row.kind)).toEqual(["turn", "answer", "turn", "proposal"]);
  for (const path of ["/api/v1/start-plans", "/api/v1/commands", "/api/v1/profile/sign-in", "/api/v1/settings/chatgpt-account/sign-in"]) {
    const response = await fetch(new URL(path, origin), { method: "POST", body: "{}",
      headers: { origin, "content-type": "application/json", "x-relay-session": session } });
    expect(response.status, path).toBe(403);
    expect(await response.json(), path).toMatchObject({ code: "PROFILE_TRANSITION_BLOCKED" });
  }
  await stop();
}

async function openSeededDashboard(workspace: string, clock: Clock) {
  const lock = await acquireRuntimeLifetimeLock(0);
  cleanups.push(() => lock.close());
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
  cleanups.push(() => machine.release());
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(workspace, name));
  const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
  cleanups.push(() => runtime.logout.close());
  const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: clock.now().toISOString() });
  assert.ok(active.state === "active");
  const realFetch = globalThis.fetch, outbound: string[] = [];
  vi.stubGlobal("fetch", ((url, options) => {
    const host = new URL(url instanceof Request ? url.url : url).hostname;
    if (host !== "127.0.0.1") { outbound.push(host); throw new Error("unexpected-external-request"); }
    return realFetch(url, options);
  }) satisfies typeof fetch);
  const spawn = vi.fn(() => { throw new Error("unexpected-worker-start"); });
  const preflight = vi.fn(healthyRuntimePreflightRunners);
  const dashboard = await composeDashboardRuntime({ lifetimeLock: lock, admission: machine, profile: { runtime, token: active.token },
    repoRoot: workspace, clock, isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {},
    preflightRunnerFactory: preflight, workerProcess: { spawn } });
  cleanups.push(() => dashboard.stop());
  return { client: createDashboardClient({ baseUrl: `http://127.0.0.1:${String(dashboard.port)}` }), outbound, spawn, preflight };
}

function isolatedHome(seedAt = Date.parse(fixtureInstant)) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-seed-copy-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const preload = join(home, "seed-copy-home.mjs");
  writeFileSync(preload, `
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    const user = os.userInfo();
    os.userInfo = () => ({ ...user, homedir: process.env.HOME });
    syncBuiltinESMExports();
    const seedAt = ${String(seedAt)};
    Date.now = () => seedAt;
    globalThis.Date = new Proxy(Date, {
      construct(target, args, newTarget) {
        return Reflect.construct(target, args.length === 0 ? [seedAt] : args, newTarget);
      },
    });
    globalThis.fetch = () => { throw new Error("unexpected outbound fetch"); };
  `);
  const data = process.platform === "win32" ? home : join(home, "Library", "Application Support");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  return {
    data,
    run: (profile: string, binding?: ProfileDatabaseBinding) => {
      const env = credentialKeychainTestEnvironment({ ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home });
      if (binding !== undefined) {
        const account = `${binding.installationId}:${binding.profileId}`;
        env.RELAY_TEST_KEYCHAIN = JSON.stringify(FakeKeyringEntry.snapshot()
          .map(([name, key]) => [name === `Relay:${account}` ? `Relay:${profile}:${account}` : name, key]));
      }
      return spawnSync(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href, entry, profile], {
        env, encoding: "utf8", timeout: 20_000,
      });
    },
  };
}

it("refuses production at the command line", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", entry, "production"], {
    encoding: "utf8", timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Usage: tsx scripts/profiles/seed-copy.ts <development|staging>");
});

it("refuses a copy path that aliases the production data root", () => {
  const { data, run } = isolatedHome();
  const production = join(data, "Relay");
  const sentinel = join(production, ".tracker", "control", "installation.json");
  mkdirSync(join(production, ".tracker", "control"), { recursive: true, mode: 0o700 });
  writeFileSync(sentinel, "production sentinel");
  symlinkSync(production, join(data, "Relay-development"), "junction");

  const result = run("development");
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("seed-copy-target-refused");
  expect(readFileSync(sentinel, "utf8")).toBe("production sentinel");
});

it("refuses while the development lifetime port is held", async () => {
  const { run } = isolatedHome();
  const lock = await acquireRuntimeLifetimeLock(runtimeProfiles.development.lockPort);
  try {
    const result = run("development");
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("seed-copy-profile-running");
  } finally { await lock.close(); }
});

it.each([
  { at: fixtureInstant, from: ["2026-11-18", "2026-10-26", "2026-08-27"], to: "2026-11-24" },
  { at: "2026-11-30T20:00:00.000Z", from: ["2026-11-24", "2026-11-01", "2026-09-02"], to: "2026-11-30" },
  { at: "2026-12-01T20:00:00.000Z", from: ["2026-11-25", "2026-11-02", "2026-09-03"], to: "2026-12-01" },
])("replaces its synthetic history and retains imported rows outside operational authority at $at", async ({ at, from: startDays, to }) => {
  const clock = manualClock(new Date(at));
  const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);
  const { data, run } = isolatedHome(clock.nowMs());
  const workspace = join(data, "Relay-development");
  mkdirSync(workspace, { mode: 0o700 });
  const source = await openCurrentWorld();
  const copy = await createBoundProfileFixture({ workspace });
  cleanups.push(() => copy.close());
  if (source.database.authority.runtimeConfig.get() === undefined) source.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const imported = runRecordOf({ seed: 602, enqueuedAt: clock.now().toISOString(), displayName: "Imported example" });
  source.database.authority.runs.enqueue(imported);
  const { runId, workflow, attempt, traceId } = imported.envelope;
  const importedTimeline = (() => {
    using logs = bindFixtureLogFiles(source.database, { path: source.authorityPath, stateRoot: source.stateRoot, admission: source.admission });
    createNoteTimelineWriter({ repository: source.database.authority.timelineEvents, clock }).emitNote({ workflow,
      address: { runId, attempt, traceId, spanPath: traceId }, level: "step", message: "Imported example step" });
    return logs.reader.page({ runId, limit: 20 });
  })();
  expect(importedTimeline).toHaveLength(1);
  const importedNotice = { ...NOTIFICATION, links: [{ kind: "run", runId: imported.envelope.runId }] };
  source.database.authority.notifications.create(importedNotice);
  const backup = await takeBackup(source);
  const binding = copy.admission.profileBinding;
  const database = AuthorityDatabase.open(copy.admission, { path: copy.path, busyTimeoutMs: 250, migrationOwner: "seed-copy-test" },
    clock, undefined, undefined, undefined, boundProfileCredentials(copy.admission));
  let retained;
  try {
    await importIsolatedProfileData(copy.admission, database, { source: { manifestPath: backup.manifestPath, binding: source.admission.profileBinding },
      destination: binding }, clock);
    retained = database.dashboardHistory().authority.runs.get(imported.envelope.runId);
    expect(retained?.lifecycle).toMatchObject({ state: "terminal", outcome: "discarded" });
  } finally { database.close(); }
  await copy.closeController();
  const localBefore = readFileSync(copy.path);

  const readHistory = async () => {
    const lock = await acquireRuntimeLifetimeLock(0);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const admission = machine.profiles.admitProfile(binding.profileId);
      try {
        const native = AuthorityDatabase.open(admission, { path: copy.path, busyTimeoutMs: 250, migrationOwner: "seed-copy-test",
          openMode: "storage-doctor-read-only-no-migrate" }, clock);
        try {
          const history = native.dashboardHistory();
          const { runs, notifications } = history.authority;
          using archive = openReadOnlyDatabase(historyArchivePath(copy.stateRoot), 250);
          const page = archive.prepare("SELECT * FROM timeline_events WHERE run_id=? ORDER BY cursor LIMIT ?");
          const timeline = (id: string, limit: number) => page.all(id, limit).map(timelineEventFromRow);
          expect(native.authority.runs.listWorkflows()).toEqual([]);
          expect(native.authority.runs.listNonTerminal()).toEqual([]);
          expect(native.authority.runs.listParkedAtGate()).toEqual([]);
          expect(native.authority.notifications.listByActor("local-operator")).toEqual([]);
          expect(runs.get(imported.envelope.runId)).toEqual(retained);
          expect(notifications.get(importedNotice.notificationId)).toEqual(importedNotice);
          expect(timeline(runId, 20)).toEqual(importedTimeline);
          const generated = runs.listWorkflows().flatMap(workflow => runs.listByWorkflow(workflow)).filter(row => row.envelope.runId !== imported.envelope.runId);
          const notices = notifications.listByActor("local-operator").filter(row => row.notificationId !== importedNotice.notificationId);
          const analytics = startDays.map(from => queryActivitySummaries(history,
            { from, to, generatedAt: clock.now().toISOString() },
            { ledger: createTransactionHistory(history.authority), descriptors: { resolve: id => READABLE_WORKFLOW_MODULES.find(row => row.descriptor.id === id)?.descriptor } }));
          const timelines = generated.map(row => timeline(row.envelope.runId, 200));
          return { generated, notices, analytics, timelines };
        } finally { native.close(); }
      } finally { admission.release(); }
    } finally { machine.release(); await lock.close(); }
  };

  const first = run("development", binding);
  expect(first.error).toBeUndefined();
  expect(first.status, first.stderr).toBe(0);
  expect(readFileSync(copy.path)).toEqual(localBefore);
  const seeded = await readHistory();
  const second = run("development", binding);
  expect(second.error).toBeUndefined();
  expect(second.status, second.stderr).toBe(0);
  assert.deepEqual(await readHistory(), seeded);
  expect(readFileSync(copy.path)).toEqual(localBefore);

  const { client, outbound, spawn, preflight } = await openSeededDashboard(workspace, clock);
  const days = new Set([imported, ...seeded.generated].map(row => searchPartitionDay(new Date(row.envelope.enqueuedAt))));
  expect(days.size).toBe(90);
  const rows = new Map<string, Awaited<ReturnType<typeof client.dashboardDay>>["queueSurfaces"][number]>();
  for (const day of days) for (const row of (await client.dashboardDay(day)).queueSurfaces) rows.set(row.runId, row);
  const notificationIds = (await client.notificationSnapshot()).map(row => row.notificationId);
  expect(notificationIds).toEqual(expect.arrayContaining([importedNotice, ...seeded.notices].map(row => row.notificationId)));
  await expectTimelines(client, seeded.generated, rows);
  await expectLiveSamples(client, seeded.generated, preflight, clock);
  expect(outbound).toEqual([]);
  expect(spawn).not.toHaveBeenCalled();

  const workflowIds = WORKFLOW_MODULES.map(({ descriptor }) => descriptor.id);
  const skippedChildOnlyWorkflows = CHILD_ONLY_WORKFLOW_MODULES.map(({ descriptor }) => descriptor.id);
  expect(JSON.parse(first.stdout)).toMatchObject({ skippedChildOnlyWorkflows });
  expect(new Set(seeded.generated.map(row => row.envelope.workflow))).toEqual(new Set(workflowIds));
  for (const { workflows, days } of seeded.analytics) {
    expect(workflows).toHaveLength(workflowIds.length);
    expect(days.every(day => day.runs > 0)).toBe(true);
    for (const workflow of workflows) {
      expect(Object.values(workflow.outcomes).every(count => count > 0)).toBe(true);
      expect(workflow.typicalTime.meanMs.state).toBe("present");
      expect(workflow.failedAt.some(step => step.state === "known")).toBe(true);
    }
  }
  expect(seeded.analytics.map(report => report.days.length)).toEqual([7, 30, 90]);
  expect(seeded.generated.every(row => row.displayName?.startsWith("Synthetic ") === true && row.envelope.dryRun === (row.lifecycle.state !== "parked-write"))).toBe(true);
  const workStudyEid = WorkStudyCanonicalInput.parse(canonicalInputSamples(WorkStudyCanonicalInput)[0]).emplId;
  const sampleEids = new Map([["work-study", workStudyEid], ["ucpath-check", PERSON_LOOKUP_EXAMPLE_EID]]);
  for (const { descriptor } of WORKFLOW_MODULES) {
    const runs = seeded.generated.filter(row => row.envelope.workflow === descriptor.id);
    for (const { input } of runs) {
      expect(descriptor.canonicalInput.parse(descriptor.input.parse(input.raw))).toEqual(input.parsed.value);
      const values = JSON.stringify([input.raw, input.parsed.value]);
      expect(values).not.toMatch(/\b(?:\d{9}|\d{3}-\d{2}-\d{4})\b/u);
      const eid = sampleEids.get(descriptor.id);
      expect(values.match(/\b10\d{6}\b/gu) ?? []).toEqual(eid === undefined ? [] : [eid, eid]);
    }
    const outcomes = runs.flatMap(({ lifecycle }) => lifecycle.state === "terminal" ? [lifecycle.outcome] : []);
    for (const outcome of ["done", "failed", "cancelled", "interrupted"]) expect(outcomes, descriptor.id).toContain(outcome);
    expect(runs.some(({ lifecycle }) => lifecycle.state === "parked-gate"), descriptor.id).toBe(true);
    expect(runs.some(({ pause }) => pause?.state === "paused"), descriptor.id).toBe(true);
  }
  expect(new Set(seeded.notices.map(row => row.trigger))).toEqual(new Set(NotificationTriggerSchema.options));
  expect(seeded.notices.some(row => row.count > 1)).toBe(true);
  expect(JSON.parse(first.stdout)).toMatchObject({ todayByState: { queued: servedModules.length, running: servedModules.length,
    "needs-duo": servedModules.filter(({ descriptor }) => hasBrowsers(descriptor.id)).length } });
});

/** The header status each seeded state must draw. */
const HEADER_STATUS: Record<string, string> = { queued: "Queued", running: "Running", cancelling: "Cancelling", "needs-duo": NEEDS_DUO_LABEL,
  paused: "Paused", waiting: "Review", succeeded: "Done", failed: "Failed", cancelled: "Cancelled", "needs-review": "Write parked" };

/** Every generated run reads as a real one: its recorded setup leads its Logs in order, its state card follows, and the header says its state. */
async function expectTimelines(client: ReturnType<typeof createDashboardClient>, generated: readonly RunRecord[],
  rows: ReadonlyMap<string, Awaited<ReturnType<typeof client.dashboardDay>>["queueSurfaces"][number]>) {
  const panels = new Map<string, Awaited<ReturnType<typeof client.runPanels>>[number]>();
  for (let start = 0; start < generated.length; start += RUN_PANEL_BATCH_LIMIT) {
    const ids = generated.slice(start, start + RUN_PANEL_BATCH_LIMIT).map(run => run.envelope.runId);
    for (const panel of await client.runPanels(ids)) panels.set(panel.detail.runId, panel);
  }
  for (const run of generated) {
    const row = rows.get(run.envelope.runId), name = run.displayName ?? "";
    assert.ok(row !== undefined, name);
    const panel = panels.get(run.envelope.runId);
    assert.ok(panel !== undefined, name);
    const state = name.split(" ").at(-1) ?? "";
    expect(renderToStaticMarkup(createElement(RunStateChips, { row })).replace(/<[^>]*>/gu, " "), name).toContain(HEADER_STATUS[state]);
    expect(isStarting(row), name).toBe(false);
    expect(isNeedsDuo(row), name).toBe(state === "needs-duo");
    if (run.claimGeneration === 0) {
      expect(state, name).toBe("queued");
      expect(panel.detail.runId).toBe(run.envelope.runId);
      continue;
    }
    assert.equal(panel.detail.rowRevision, row.rowRevision, name);
    const logs = runPanelSnapshot(row, panel);
    expect(logs.detail.runId).toBe(run.envelope.runId);
    const { steps } = projectRunLogs(logs, client);
    expect(steps.map(step => step.time), name).not.toContain("—");
    const descriptor = WORKFLOW_MODULES.find(module => module.descriptor.id === run.envelope.workflow)?.descriptor;
    assert.ok(descriptor !== undefined, name);
    const noted = steps.flatMap((step, index) => descriptor.timeline.some(group => group.label === step.title) ? [{ index, title: step.title }] : []);
    expect(steps.map(step => step.title), name).not.toContain("Run note");
    // Every started step has a row under its displayed group, in group order.
    const spanless = new Set<string>(descriptorRuntimeNodes(descriptor).filter(node => node.kind === "gate" || node.kind === "child-run").map(node => node.id));
    const order = projectRunTimeline(descriptor.timeline).filter(group => group.nodes.some(node => !spanless.has(node.id)));
    const positions = noted.map(note => order.findIndex(group => group.label === note.title));
    expect(noted.length, name).toBeGreaterThan(0);
    expect(positions.every(position => position >= 0), name).toBe(true);
    expect([...positions].sort((left, right) => left - right), name).toEqual(positions);
    if (state === "succeeded") expect(new Set(noted.map(note => note.title)).size, name).toBe(order.length);
    // Each recorded step is its own row with its title, state and time, even when several share one group.
    const stepRows = steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "note" && / · (Done|Running)$/u.test(entry.message) ? [entry] : []));
    expect(stepRows.every(row => row.time !== "—"), name).toBe(true);
    if (state === "succeeded") expect(stepRows.length, name).toBe(descriptor.timeline.flatMap(group => group.nodes).filter(node => !spanless.has(node.id)).length);
    if (state === "needs-duo") expect(noted.map(note => note.title), name).toEqual([order[0]?.label]);
    const cards = steps.flatMap((step, index) => step.entries.some(entry => entry.kind === "decision") || step.title === "Run cancelled" ? [{ index, title: step.title }] : []);
    const parkedWrite = run.lifecycle.state === "parked-write";
    const hasGate = descriptorRuntimeNodes(descriptor).some(node => node.kind === "gate" && node.resolvedBy === "operator");
    const expected = ["paused", "cancelled", "needs-review", "failed"].includes(state) ? 1 : 0;
    if (state === "waiting" && hasGate) expect(["note", "decision"], name).toContain(steps.at(-1)?.entries.at(-1)?.kind);
    else expect(cards, name).toHaveLength(expected);
    if (state === "paused") {
      expect(cards[0]?.title, name).toBe("Run paused");
      // The pause is recorded after the last finished step, never at the run's start.
      const clock = (time: string | undefined) => Date.parse(`2000-01-01 ${time ?? ""}`);
      const pauseAt = clock(steps[cards[0]?.index ?? -1]?.time);
      const lastRow = stepRows.at(-1);
      if (lastRow !== undefined) expect(pauseAt, name).toBeGreaterThanOrEqual(clock(lastRow.time));
    }
    if (state === "cancelled") expect(cards[0]?.title, name).toBe("Run cancelled");
    if (parkedWrite) expect(steps[cards[0]?.index ?? -1]?.entries.flatMap(entry => entry.kind === "decision" ? [entry.decision.title] : []).join(), name).toMatch(/termination/iu);
    else if (state === "needs-review") expect(cards[0]?.title, name).toBe("Run not responding");
    for (const card of cards) expect(card.index, name).toBeGreaterThanOrEqual(noted.at(-1)?.index ?? -1);
  }
  expect(generated.filter(run => run.lifecycle.state === "parked-write").map(run => run.envelope.workflow)).toEqual(["separations"]);
}

/** Today's sample queue and Sessions show every live state, and every action on them is refused or stays on the card. */
async function expectLiveSamples(client: ReturnType<typeof createDashboardClient>, generated: readonly RunRecord[], preflight: { mock: { calls: unknown[] } }, clock: Clock) {
  const today = searchPartitionDay(clock.now());
  const live = generated.filter(row => row.displayName?.includes(" today ") === true);
  const served = new Set(servedModules.map(({ descriptor }) => descriptor.id));
  expect(live.every(row => served.has(row.envelope.workflow))).toBe(true);
  for (const { descriptor } of servedModules) {
    const runs = live.filter(row => row.envelope.workflow === descriptor.id);
    expect(new Set(runs.map(row => row.lifecycle.state)), descriptor.id)
      .toEqual(new Set(["queued", "running", "parked-gate", "terminal", ...descriptor.id === "separations" ? ["parked-write"] : []]));
    expect(runs.some(row => row.cancelRequested === true), descriptor.id).toBe(true);
    expect(runs.some(row => row.pause?.state === "paused"), descriptor.id).toBe(true);
    expect(runs.every(row => searchPartitionDay(new Date(row.envelope.enqueuedAt)) === today), descriptor.id).toBe(true);
  }
  const day = await client.dashboardDay(today);
  const rows = day.queueSurfaces.filter(row => live.some(run => run.envelope.runId === row.runId));
  expect(rows).toHaveLength(live.length);
  expect(new Set(rows.map(row => row.status))).toEqual(new Set(["queued", "running", "cancelling", "awaiting-approval", "blocked", "done", "failed", "cancelled"]));
  for (const workflowId of served) {
    const statuses = rows.filter(row => row.workflowId === workflowId).map(row => row.status);
    // A browserless workflow has no Duo wait, so it shows exactly one Running row.
    expect(statuses.filter(status => status === "running"), workflowId).toHaveLength(1);
    for (const status of ["queued", "cancelling", "done", "failed", "cancelled"]) expect(statuses, workflowId).toContain(status);
    expect(live.some(row => row.envelope.workflow === workflowId && row.displayName?.endsWith(" needs-duo") === true), workflowId).toBe(hasBrowsers(workflowId));
  }
  const groups = queueBatches(day.queueSurfaces).filter(batch => batch.members.every(member => live.some(run => run.envelope.runId === member.runId)));
  expect(groups.map(batch => [batch.workflowId, batch.status])).toEqual([["person-lookup", "partial"]]);
  const cards = day.workerCards.filter(card => card.sample === true);
  expect(day.workerCards.filter(card => card.workerId.includes("-sample-"))).toEqual(cards);
  expect(cards.every(card => served.has(card.workflowId))).toBe(true);
  assert.ok(day.workerAuthority.state === "present");
  expect(day.workerAuthority.members.filter(member => cards.some(card => card.workerId === member.workerId))).toEqual([]);
  const boot = await client.bootstrap();
  const catalog = buildWorkflowCatalog(launchWorkflows(parseWorkflows(boot.workflows)), undefined, boot.featureAvailability, "served");
  expect(catalog.find(entry => entry.id === "ucpath-check")?.launch.state).toBe("unavailable");
  const sessions = sessionsFromDay(day, catalog, clock.now().toISOString());
  assert.ok(sessions.state === "ready", JSON.stringify(sessions));
  expect(sessions.workers.map(worker => worker.id)).toEqual(expect.arrayContaining(cards.map(card => card.workerId)));
  expect(sessions.workers.find(worker => worker.workflowId === "ucpath-check")?.workflow).toBe("Check in UCPath");
  expect(new Set(cards.map(card => card.state))).toEqual(new Set(["running", "idle", "waiting", "starting", "failed"]));
  // A stopping worker reads as a real one does: still running its cancelled step, with the stop pending.
  const stopping = cards.filter(card => card.directive === "stop");
  expect(stopping.length).toBeGreaterThan(0);
  for (const card of stopping) {
    expect(sessions.workers.find(worker => worker.id === card.workerId), card.workerId).toMatchObject({ state: "running", note: "This step is cancelled" });
  }
  expect(new Set(cards.flatMap(card => card.browsers.map(browser => browser.signIn)))).toEqual(new Set(["signed-in", "needs-duo", "signing-in", "unknown"]));
  expect(cards.some(card => card.lastBrowsers?.length)).toBe(true);
  const claimed = live.filter(row => row.lifecycle.state === "running");
  for (const run of claimed) {
    const card = cards.find(entry => "workerId" in run.lifecycle && entry.workerId === run.lifecycle.workerId);
    expect(card?.currentRun).toEqual({ state: "present", runId: run.envelope.runId, traceId: run.envelope.traceId });
  }

  const envelope = (source: string) => ({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source });
  const [running] = claimed;
  const samples = [running, ...live.filter(row => row.lifecycle.state !== "running")];
  const samplesPerBatch = 4;
  for (let offset = 0; offset < samples.length; offset += samplesPerBatch) {
    await Promise.all(samples.slice(offset, offset + samplesPerBatch).map(async sample => {
      const target = { runId: sample.envelope.runId, expectedVersion: sample.version };
      await Promise.all((["pause", "cancel", "resume", "retry"] as const).map(async type => {
        const command = { ...envelope("queue-row"), family: "run", type, target };
        expect(await client.executeCommand(command)).toEqual({ state: "rejected", commandId: command.commandId, code: "SAMPLE_RUN_REFUSED", message: "Sample run: nothing runs." });
      }));
      expect(await client.rerunValues(target)).toEqual({ state: "refused", code: "sample-run" });
    }));
  }
  // The review card's own answers are refused too, before any resolver reads the sample's intent.
  const underReview = live.find(row => row.lifecycle.state === "parked-write");
  assert.ok(underReview?.lifecycle.state === "parked-write");
  for (const type of ["recheck-write", "resolve-write-absent"] as const) {
    const command = { ...envelope("run-detail"), family: "run", type, target: { runId: underReview.envelope.runId, expectedVersion: underReview.version,
      writeIntentId: underReview.lifecycle.writeIntentId, intentGeneration: 1, writeAttemptId: randomUUID(), bindingProofDigest: "a".repeat(64) },
      payload: { occurrenceKeyDigest: "a".repeat(64) } };
    expect(await client.executeCommand(command)).toMatchObject({ state: "rejected", code: "SAMPLE_RUN_REFUSED" });
  }
  const bulk = envelope("queue");
  const targets = live.slice(0, 2).map(sample => ({ runId: sample.envelope.runId, expectedVersion: sample.version }));
  const bulkResult = await client.executeBulkCommand({ ...bulk, bulkCommandId: bulk.commandId, family: "run", type: "resume", mode: "best-effort", targets });
  assert.equal(bulkResult.state, "vector");
  expect(bulkResult.results.map(result => result.outcome === "refused" && result.code)).toEqual(["SAMPLE_RUN_REFUSED", "SAMPLE_RUN_REFUSED"]);
  expect((await client.notificationSnapshot()).some(notice => notice.kind === "command"
    && notice.link.kind === "bulk-result" && notice.link.bulkCommandId === bulk.commandId)).toBe(false);

  const parked = live.find(row => row.lifecycle.state === "parked-gate");
  assert.ok(parked?.lifecycle.state === "parked-gate");
  const answer = { ...envelope("run-detail"), family: "gate", type: "answer-gate-arm",
    target: { runId: parked.envelope.runId, gateId: parked.lifecycle.gateId, expectedVersion: parked.version }, payload: { arm: "approve" } };
  expect(await client.executeCommand(answer)).toEqual({ state: "rejected", commandId: answer.commandId, code: "SAMPLE_RUN_REFUSED", message: "Sample run: nothing runs." });
  const preflights = preflight.mock.calls.length;
  await expect(client.submitStartPlan({ workflowId: running.envelope.workflow, dryRun: true, submissions: [running.input.raw], browserMode: "headless", captureBrowserScreenshots: false,
    rerunSource: { runId: running.envelope.runId, expectedVersion: running.version, intent: "rerun", selectedStepKeys: ["all"] } })).rejects.toMatchObject({ status: 409, code: "SAMPLE_RUN_REFUSED" });
  expect(preflight.mock.calls).toHaveLength(preflights);

  // Stop on a running card and close on an idle one each remove the card from the served Sessions.
  const scope = { actorId: "local-operator", client, authority: {}, dayRequest: {} };
  const executor = new CommandExecutor(() => scope);
  let snapshot = day;
  const port = createSessionPreviewPort(() => ({ catalog, binding: {
    client, executor, scope, day: today, now: () => clock.now().toISOString(),
    dayState: { request: scope.dayRequest, rows: createRowStore(), day: { state: "loaded", value: snapshot },
      connection: { state: "live" }, queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined, subscribePublications: () => { throw new Error("fixture publications are not served"); }, refresh() {} },
  } }));
  const removed = [["stop", cards.find(entry => entry.state === "running" && entry.directive === "run")], ["remove", cards.find(entry => entry.state === "idle")]] as const;
  for (const [action, card] of removed) {
    assert.ok(card?.controls?.basis.state === "present", action);
    const result = await port.send({ id: randomUUID(), target: card.workerId, action, authorityKey: sessionWorkerAuthorityKey(card) });
    expect(result.state, action).toBe("confirmed");
    assert.ok(result.data?.state === "ready", JSON.stringify(result));
    expect(result.data.workers.some(worker => worker.id === card.workerId), action).toBe(false);
    snapshot = await client.dashboardDay(today);
    expect(snapshot.workerCards.some(entry => entry.workerId === card.workerId), action).toBe(false);
  }
  expect((await client.runDetail(running.envelope.runId)).runId).toBe(running.envelope.runId);
}
