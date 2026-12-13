import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { composeDashboardRuntime } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { isStartupProfileHeld } from "../../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../../src/backend/storage/sqlite/backup-service.js";
import * as readHosts from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { historyArchivePath, writeHistoryArchive } from "../../../../../src/backend/storage/sqlite/isolated-history-store.js";
import type { ReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { ConfigSnapshotIdSchema, IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

const AT = "2026-10-21T12:00:00.000Z";
const DAY = searchPartitionDay(new Date(AT));
const OPEN = { busyTimeoutMs: 250, migrationOwner: "unreadable-run-composition" };
type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;
const ActivitySchema = z.object({ rows: z.array(z.object({ id: z.string() }).passthrough()) });
const StartupSchema = z.object({ runs: z.array(z.object({ envelope: z.object({ runId: z.string() }) })) });

async function attachArchive(fixture: Fixture) {
  const source = await createBoundProfileFixture();
  try {
    using writer = AuthorityDatabase.open(source.admission, { ...OPEN, path: source.path }, manualClock(new Date(AT)), undefined, undefined, undefined,
      boundProfileCredentials(source.admission));
    const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
    writer.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId });
    const archived = runRecordOf({ seed: 936, enqueuedAt: AT });
    archived.envelope.configSnapshotId = configSnapshotId;
    writer.authority.runs.enqueue(archived);
    const path = historyArchivePath(fixture.stateRoot);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    using native = new DatabaseSync(source.path, { readOnly: true });
    writeHistoryArchive(native, path, fixture.admission.profileBinding, { at: IsoInstantSchema.parse(AT) });
    chmodSync(path, 0o600);
    return archived.envelope.runId;
  } finally { await source.close(); }
}

function seedRunReferences(writer: AuthorityDatabase, runIds: readonly string[]) {
  for (const [index, runId] of runIds.entries()) writer.authority.notifications.create({ notificationId: randomUUID(), actorId: "local-operator",
    dedupeFingerprint: (index === 0 ? "c" : "d").repeat(64), trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
    title: "Fixture notice", summary: "Fixture run notice", links: [{ kind: "run", runId }], count: 1, lastSeenAt: AT, version: 1, createdAt: AT, updatedAt: AT });
  writer.bindAssistantEpoch(() => 1);
  const history = writer.authority.assistantHistory, conversationId = randomUUID(), actionId = randomUUID(), fingerprint = "a".repeat(64);
  history.apply({ operation: "create", conversationId, title: "Fixture chat" }, AT);
  const accepted = history.accept({ conversationId, messageId: randomUUID(), text: "Fixture question", modelText: "Fixture question", now: AT,
    expectedRevision: 1, subjectRef: null, attachments: [], proposalAnswer: null });
  if (accepted.state !== "accepted") throw new Error("fixture turn refused");
  const sessions = writer.authority.assistantProposals.sessions;
  expect(sessions.claim({ actionId, acceptedTurn: accepted.acceptedTurn, approvalMode: "ask", dryRun: false, contractFingerprint: fingerprint,
    requestDigest: fingerprint, claimedAt: AT, command: { commandId: randomUUID(), requestedAt: AT, requestedBy: "local-operator", source: "assistant",
      family: "start", type: "start-run", target: { workflowId: "person-lookup", startPlanId: randomUUID(), expectedVersion: 1 },
      payload: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint,
        canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint } } })).toBe(true);
  sessions.settle(actionId, { state: "started", runIds: [...runIds] });
}

async function seedConfinedRun(fixture: Fixture, clock: ReturnType<typeof manualClock>) {
  const damaged = runRecordOf({ seed: 931, enqueuedAt: AT, claimGeneration: 1 });
  const healthy = runRecordOf({ seed: 932, enqueuedAt: AT });
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
      boundProfileCredentials(fixture.admission));
    writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const backups = new AuthorityBackupService(fixture.admission, writer.backup, { directory: join(fixture.stateRoot, "backups", "authority") }, clock);
    expect((await backups.request({ trigger: "schema-migration", requiredGeneration: writer.getMeta().authorityGeneration })).manifests).toHaveLength(1);
    writer.authority.runs.enqueue(healthy);
    writer.authority.runs.enqueue(damaged);
    const { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = damaged.envelope;
    expect(testRunService(writer, clock).transition({ commandId: randomUUID(), runId, expectedVersion: damaged.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: AT } }).state).toBe("applied");
    expect(writer.authority.runCheckpoints.insert({ workflowId: workflow, itemId, nodeId: "crm-dates", attempt, claimGeneration: damaged.claimGeneration,
      runId, output: { schemaHash: HASH_A, value: "Z".repeat(300_000) }, descriptorVersion, contractFingerprint, implFingerprint: HASH_A,
      provenance: [], writtenAt: AT }).state).toBe("inserted");
    seedRunReferences(writer, [runId, healthy.envelope.runId]);
  }
  fixture.admission.release();
  fixture.machine.release();
  const bytes = readFileSync(fixture.path);
  const output = bytes.indexOf(Buffer.alloc(512, "Z"));
  expect(output).toBeGreaterThan(0);
  bytes[output + 256] = 89;
  writeFileSync(fixture.path, bytes);
  return { damaged: damaged.envelope.runId, healthy: healthy.envelope.runId };
}

async function bootPerson(fixture: Fixture, profileId: string, clock: ReturnType<typeof manualClock>) {
  const closed = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  try { await initializeRegisteredPersonStores(fixture.workspace, fixture.lifetime, { primaryDisplay: null }, clock); }
  finally { closed.mockRestore(); }
  expect(isStartupProfileHeld(fixture.lifetime, profileId)).toBe(false);
}

async function viewOf(model: ReadModel, key: Parameters<ReadModel["open"]>[0]): Promise<unknown> {
  const owner = new AbortController();
  try { return JSON.parse(await model.open(key, AbortSignal.any([owner.signal, AbortSignal.timeout(10_000)]))); }
  finally { owner.abort(); }
}

async function expectModelServes(model: ReadModel, runs: { readonly damaged: string; readonly healthy: readonly string[] }) {
  expect(model.position().state).toBe("live");
  const startup = StartupSchema.parse(await viewOf(model, "startup:0"));
  expect(startup.runs.map(run => run.envelope.runId)).toEqual(expect.arrayContaining([runs.damaged, ...runs.healthy]));
  const day = z.array(z.object({ runId: z.string() })).parse(await viewOf(model, `queue-day:${DAY}`));
  expect(day.map(row => row.runId)).toEqual(expect.arrayContaining([runs.damaged, ...runs.healthy]));
  expect(await viewOf(model, `run-detail:${runs.damaged}`)).toEqual({ refused: "RUN_UNREADABLE" });
  expect(await viewOf(model, `run-panel:${runs.damaged}`)).toEqual({ refused: "RUN_UNREADABLE" });
  for (const id of runs.healthy) expect(await viewOf(model, `run-detail:${id}`)).toMatchObject({ run: { envelope: { runId: id } } });
  expect(model.position().state).toBe("live");
}

async function expectHttpServes(baseUrl: string, runs: { readonly damaged: string; readonly healthy: readonly string[] }) {
  const client = createDashboardClient({ baseUrl });
  await vi.waitFor(async () => {
    const rows = (await client.dashboardDay(DAY)).queueSurfaces;
    expect(rows.map(row => row.runId)).toEqual(expect.arrayContaining(runs.healthy));
    expect(rows.find(row => row.runId === runs.damaged)).toMatchObject({ title: "Run unreadable", actions: [], availableSections: [] });
  }, { timeout: 10_000 });
  for (const id of runs.healthy) await expect(client.runDetail(id)).resolves.toMatchObject({ runId: id });
  await expect(client.searchRuns({ q: "" })).resolves.toMatchObject({ snapshot: expect.any(Object) });
  const notices = await client.notificationSnapshot();
  expect(notices).toHaveLength(2);
  expect(notices.filter(notice => notice.context.state === "unavailable")).toHaveLength(1);
  const activity = ActivitySchema.parse(await (await fetch(`${baseUrl}/api/v1/assistant/activity`)).json()).rows;
  const unreadable = activity.find(row => row.id === runs.damaged);
  expect(unreadable).toMatchObject({ id: runs.damaged });
  expect(unreadable).not.toHaveProperty("target");
  expect(activity.find(row => row.id === runs.healthy[0])).toMatchObject({ target: { kind: "run", runId: runs.healthy[0] } });
  for (const path of [`/api/v1/runs/${runs.damaged}`, `/api/v1/runs/panels?ids=${runs.damaged}`]) {
    const response = await fetch(`${baseUrl}${path}`);
    expect(await response.text(), path).toContain("RUN_UNREADABLE");
    expect(response.status, path).toBe(409);
  }
}

it.each([false, true])("composes the dashboard over a confined run and keeps every healthy run served (archive=%s)", async archive => {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date(AT));
  const original = readHosts.createDashboardReadHost;
  const hosts: readHosts.DashboardReadLanes[] = [];
  const spy = vi.spyOn(readHosts, "createDashboardReadHost").mockImplementation(input => {
    const lanes = original(input);
    hosts.push(lanes);
    return lanes;
  });
  let runtime: ReturnType<typeof composeProfileRuntime> | undefined;
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  try {
    const { profileId } = fixture.admission.profileBinding;
    const archived = archive ? [await attachArchive(fixture)] : [];
    const { damaged, healthy } = await seedConfinedRun(fixture, clock);
    await bootPerson(fixture, profileId, clock);
    const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(fixture.workspace, name));
    runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
    const active = runtime.storage.session.signIn({ ...BOUND_FIXTURE_SIGN_IN, at: AT });
    if (active.state !== "active") throw new Error("fixture sign-in refused");
    dashboard = await composeDashboardRuntime({ admission: machine, lifetimeLock: fixture.lifetime, repoRoot: fixture.workspace,
      profile: { runtime, token: active.token }, isolation: rebuildRuntimeIsolation, clock, env: {}, backendPortOverride: 0,
      frontendPortOverride: 0, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { spawn() { throw new Error("fixture forbids real workers"); } } });
    const lanes = hosts.find(host => host.model !== undefined);
    if (lanes?.model === undefined) throw new Error("production composition did not request the model lane");
    const baseUrl = `http://127.0.0.1:${String(dashboard.port)}`;
    const before = { damaged, healthy: [healthy, ...archived] };
    await expectModelServes(lanes.model, before);
    await expectHttpServes(baseUrl, before);

    const { database } = runtime.storage.selectedContext(active.token);
    const added = runRecordOf({ seed: 937, enqueuedAt: AT });
    database.authority.runs.enqueue(added);
    lanes.refreshModel?.();
    await lanes.model.whenAt(database.changes.capturedChangeKey().changeLogSeq, AbortSignal.timeout(10_000));
    const after = { damaged, healthy: [...before.healthy, added.envelope.runId] };
    await expectModelServes(lanes.model, after);
    await expectHttpServes(baseUrl, after);
    expect(() => database.authority.runs.get(damaged)).toThrow(/Run unreadable/u);
  } finally {
    spy.mockRestore();
    try { if (dashboard !== undefined) await dashboard.stop(); else await runtime?.logout.close(); }
    finally { await fixture.close(); }
  }
});
