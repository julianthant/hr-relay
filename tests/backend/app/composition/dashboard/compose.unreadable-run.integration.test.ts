import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "csv-parse/sync";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { composeDashboardRuntime } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../../src/backend/app/composition/startup-person-stores.js";
import { resolveConfigWithProvenance } from "../../../../../src/backend/app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { profileBrowserClosure } from "../../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { requireStoreWitness, storeOwner } from "../../../../../src/backend/storage/admission/stopped-store-witness.js";
import { provesCheckpointMismatch } from "../../../../../src/backend/storage/sqlite/checkpoint-witness.js";
import { withReadonlyAuthoritySnapshot } from "../../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { isStartupProfileHeld, startupStandingForProfile } from "../../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../../src/backend/storage/sqlite/backup-service.js";
import * as readHosts from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { historyArchivePath, writeHistoryArchive } from "../../../../../src/backend/storage/sqlite/isolated-history-store.js";
import type { ReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { QueueSurfaceWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { ConfigSnapshotIdSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { damageTerminalChainCheckpoint, seedFinishedRunTerminalChain, TERMINAL_CHAIN_NODE } from "../../../../support/fixtures/integration/finished-run-terminal-chain.js";
import { TERMINAL_SEPARATIONS_RUN } from "../../../../support/fixtures/integration/separations-run-fixtures.js";
import { CONFIG_SNAPSHOT, HASH_A } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { createAuthorityAccountingTestWorld } from "../../../../support/helpers/backend/authority-accounting-world.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor, separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";

const AT = "2026-10-21T12:00:00.000Z";
const DAY = searchPartitionDay(new Date(AT));
const OPEN = { busyTimeoutMs: 250, migrationOwner: "unreadable-run-composition" };
type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;
const ActivitySchema = z.object({ rows: z.array(z.object({ id: z.string() }).passthrough()) });
const StartupSchema = z.object({ runs: z.array(z.object({ envelope: z.object({ runId: z.string() }) })) });

function profileSnapshot({ admission }: Fixture, clock: ReturnType<typeof manualClock>) {
  const { stateRoot, artifactRoot } = admission;
  const resolved = resolveConfigWithProvenance({}, { primaryDisplay: null }, clock, { stateRoot, artifactRoot });
  return { ...CONFIG_SNAPSHOT, ...resolved, capturedAt: AT };
}

async function attachArchive(fixture: Fixture, clock: ReturnType<typeof manualClock>) {
  const source = await createBoundProfileFixture();
  try {
    using writer = AuthorityDatabase.open(source.admission, { ...OPEN, path: source.path },
      { clock, credentials: boundProfileCredentials(source.admission) });
    const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
    const snapshot = profileSnapshot(source, clock);
    writer.authority.runtimeConfig.initialize({ ...snapshot, configSnapshotId });
    const archived = runRecordOf({ seed: 936, enqueuedAt: AT });
    archived.envelope.configFingerprint = snapshot.fingerprint;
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

function seedRunReferences(writer: AuthorityDatabase, runIds: readonly [string, string]) {
  for (const [index, runId] of runIds.entries()) writer.authority.notifications.create({ notificationId: randomUUID(), actorId: "local-operator",
    dedupeFingerprint: (index === 0 ? "c" : "d").repeat(64), trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
    title: "Fixture notice", summary: "Fixture run notice", links: [{ kind: "run", runId }], count: 1, lastSeenAt: AT, version: 1, createdAt: AT, updatedAt: AT });
  writer.bindAssistantEpoch(() => 1);
  seedSession(writer, runIds[0], separationsDescriptor.id);
  seedSession(writer, runIds[1], "person-lookup");
}

function seedSession(writer: AuthorityDatabase, runId: string, workflowId: string) {
  const history = writer.authority.assistantHistory, conversationId = randomUUID(), actionId = randomUUID(), fingerprint = "a".repeat(64);
  history.apply({ operation: "create", conversationId, title: "Fixture chat" }, AT);
  const accepted = history.accept({ conversationId, messageId: randomUUID(), text: "Fixture question", modelText: "Fixture question", now: AT,
    expectedRevision: 1, subjectRef: null, attachments: [], proposalAnswer: null });
  if (accepted.state !== "accepted") throw new Error("fixture turn refused");
  const sessions = writer.authority.assistantProposals.sessions;
  expect(sessions.claim({ actionId, acceptedTurn: accepted.acceptedTurn, approvalMode: "ask", dryRun: false, contractFingerprint: fingerprint,
    requestDigest: fingerprint, claimedAt: AT, command: { commandId: randomUUID(), requestedAt: AT, requestedBy: "local-operator", source: "assistant",
      family: "start", type: "start-run", target: { workflowId, startPlanId: randomUUID(), expectedVersion: 1 },
      payload: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint,
        canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint } } })).toBe(true);
  sessions.settle(actionId, { state: "started", runIds: [runId] });
}

function seedDueDiagnostic(writer: AuthorityDatabase, run: ReturnType<typeof runRecordOf>) {
  const bundleId = randomUUID(), { runId, configFingerprint, contractFingerprint } = run.envelope;
  writer.authority.diagnosticBundles.insert({ bundleId, runId, origin: { kind: "operator-request", requestedBy: "local-operator" },
    createdAt: "2026-09-01T00:00:00.000Z", contentDigest: HASH_A, configFingerprint, descriptorFingerprint: contractFingerprint,
    redaction: { fields: [], warnings: [] }, retention: { kind: "ordinary", purgeAfter: "2026-10-01T00:00:00.000Z" }, attachments: [] });
  return bundleId;
}

async function seedConfinedRun(fixture: Fixture, clock: ReturnType<typeof manualClock>) {
  const snapshot = profileSnapshot(fixture, clock);
  const { id, version, subjectProjection } = separationsDescriptor;
  if (subjectProjection === undefined) throw new Error("Separations subject projection missing");
  const damaged = runRecordOf({ seed: 931, workflow: id, descriptor: separationsDescriptor,
    runInput: TERMINAL_SEPARATIONS_RUN.input, enqueuedAt: AT, claimGeneration: 1 });
  const healthy = runRecordOf({ seed: 932, enqueuedAt: AT });
  const finished = runRecordOf({ seed: 933, enqueuedAt: AT });
  let bundles: { readonly damaged: string; readonly finished: string } | undefined;
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path },
      { clock, credentials: boundProfileCredentials(fixture.admission) });
    writer.authority.runtimeConfig.initialize(snapshot);
    for (const run of [damaged, healthy, finished]) run.envelope.configFingerprint = snapshot.fingerprint;
    const backups = new AuthorityBackupService(fixture.admission, writer.backup, { directory: join(fixture.stateRoot, "backups", "authority") }, clock);
    expect((await backups.request({ trigger: "schema-migration", requiredGeneration: writer.getMeta().authorityGeneration })).manifests).toHaveLength(1);
    writer.dashboard.registerRunSearchDeclarations([{ workflow: id, version, contractFingerprint: separationsDescriptor.contractFingerprint, subjectProjection }]);
    writer.authority.runs.enqueue(healthy);
    const timeline = createTimelineEmitter({ repository: writer.authority.timelineEvents, clock });
    for (const run of [damaged, finished]) {
      writer.authority.runs.enqueue(run);
      timeline.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
      expect(testRunService(writer, clock).transition({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: AT } }).state).toBe("applied");
    }
    bundles = { damaged: seedDueDiagnostic(writer, damaged), finished: seedDueDiagnostic(writer, finished) };
    const { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = damaged.envelope;
    expect(writer.authority.runCheckpoints.insert({ workflowId: workflow, itemId, nodeId: subjectProjection.nodeId, attempt, claimGeneration: damaged.claimGeneration,
      runId, output: { schemaHash: HASH_A, value: { displayedName: "Fixture Subject", emplId: "10873698", padding: "Z".repeat(300_000) } },
      descriptorVersion, contractFingerprint, implFingerprint: HASH_A,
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
  if (bundles === undefined) throw new Error("fixture diagnostics missing");
  return { configFingerprint: snapshot.fingerprint, damaged: damaged.envelope.runId, healthy: healthy.envelope.runId, finished: finished.envelope.runId, bundles };
}

async function bootPerson(fixture: Fixture, profileId: string, clock: ReturnType<typeof manualClock>) {
  const closed = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  try { await initializeRegisteredPersonStores(fixture.workspace, fixture.lifetime, { primaryDisplay: null }, clock); }
  finally { closed.mockRestore(); }
  const standing = startupStandingForProfile(fixture.lifetime, profileId);
  const reason = standing?.standing === "held" ? `${standing.step} ${standing.code}` : undefined;
  expect(isStartupProfileHeld(fixture.lifetime, profileId), reason).toBe(false);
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
  const lane = z.object({ d: z.object({ queueSurfaces: z.array(QueueSurfaceWireSchema) }) });
  const day = lane.parse(await viewOf(model, `queue-day:${DAY}`)).d.queueSurfaces;
  expect(day.find(row => row.runId === runs.damaged)).toMatchObject({ title: "Run unreadable", actions: [], availableSections: [], pipeline: [] });
  expect(day.map(row => row.runId)).toEqual(expect.arrayContaining([runs.damaged, ...runs.healthy]));
  const refusal = { state: "refused", name: "RunUnreadableError", message: "Run unreadable." };
  expect(await viewOf(model, `run-detail:${runs.damaged}`)).toEqual(refusal);
  expect(await viewOf(model, `run-panel:${runs.damaged}`)).toEqual(refusal);
  for (const id of runs.healthy) {
    const reply = z.strictObject({ state: z.literal("served"), body: z.string() }).parse(await viewOf(model, `run-detail:${id}`));
    expect(JSON.parse(reply.body)).toMatchObject({ runId: id });
  }
  expect(model.position().state).toBe("live");
}

async function expectHttpServes(baseUrl: string, runs: { readonly damaged: string; readonly healthy: readonly string[] }) {
  const statuses = new Map<string, number>();
  const client = createDashboardClient({ baseUrl, async fetchImpl(url, init) {
    const response = await fetch(url, init);
    statuses.set(url, response.status);
    return response;
  } });
  await vi.waitFor(async () => {
    const rows = (await client.dashboardDay(DAY)).queueSurfaces;
    expect(rows.map(row => row.runId)).toEqual(expect.arrayContaining([...runs.healthy]));
    expect(rows.find(row => row.runId === runs.damaged)).toMatchObject({ title: "Run unreadable", actions: [], availableSections: [] });
  }, { timeout: 10_000 });
  for (const path of [`/api/v1/runs/${runs.damaged}`, `/api/v1/runs/panels?ids=${runs.damaged}`]) {
    const response = await fetch(`${baseUrl}${path}`);
    expect(await response.text(), path).toContain("RUN_UNREADABLE");
    expect(response.status, path).toBe(409);
  }
  for (const id of runs.healthy) {
    await expect(client.runDetail(id)).resolves.toMatchObject({ runId: id });
    expect(statuses.get(`${baseUrl}/api/v1/runs/${id}`)).toBe(200);
  }
  const query = { q: "", scope: "all" as const, facets: {}, limit: 50 };
  const search = client.searchRuns(query);
  await expect(search).resolves.toHaveProperty("results");
  const page = await search;
  const expected = [runs.damaged, ...runs.healthy].sort();
  expect(page.results.map(row => row.runId).sort()).toEqual(expected);
  expect(["Fixture run", runs.damaged]).toContain(page.results.find(row => row.runId === runs.damaged)?.displayTitle);
  const selection = { kind: "search" as const, query, snapshot: { ...page.snapshot, generatedAt: page.generatedAt } };
  const csv = await client.exportSearchMetadata({ format: "csv", selection }, page.generatedAt);
  const rows = z.array(z.array(z.string())).parse(parse(new TextDecoder().decode(csv.bytes), { bom: true, relax_column_count: true }));
  const header = rows.findIndex(row => row[0] === "Run number");
  expect(header).toBeGreaterThanOrEqual(0);
  const column = rows[header].indexOf("Run id");
  expect(column).toBeGreaterThanOrEqual(0);
  const records = rows.slice(header + 1);
  expect(records.map(row => row[column]).sort()).toEqual(expected);
  const subject = rows[header].indexOf("Subject");
  expect(subject).toBeGreaterThanOrEqual(0);
  expect(records.find(row => row[column] === runs.damaged)?.[subject]).toBe("Fixture Subject");
  const diagnostic = await client.exportSearchMetadata({ format: "diagnostic", selection }, page.generatedAt);
  const exported = z.object({ rows: z.array(z.object({ runId: z.string(), displayTitle: z.string().optional() })) })
    .parse(JSON.parse(new TextDecoder().decode(diagnostic.bytes)));
  expect(exported.rows.map(row => row.runId).sort()).toEqual(expected);
  expect(["Fixture run", runs.damaged]).toContain(exported.rows.find(row => row.runId === runs.damaged)?.displayTitle);
  const notices = await client.notificationSnapshot();
  expect(notices).toHaveLength(2);
  expect(notices.filter(notice => notice.kind === "notification" && notice.context.state === "unavailable")).toHaveLength(1);
  const activity = ActivitySchema.parse(await (await fetch(`${baseUrl}/api/v1/assistant/activity`)).json()).rows;
  const unreadable = activity.find(row => row.id === runs.damaged);
  expect(unreadable).toMatchObject({ id: runs.damaged });
  expect(unreadable).not.toHaveProperty("target");
  expect(activity.find(row => row.id === runs.healthy[0])).toMatchObject({ target: { kind: "run", runId: runs.healthy[0] } });
}

type RunEnvelopeFingerprint = ReturnType<typeof runRecordOf>["envelope"]["configFingerprint"];
type SelectedDatabase = ReturnType<ReturnType<typeof composeProfileRuntime>["storage"]["selectedContext"]>["database"];
type Composed = Readonly<{ database: SelectedDatabase; model: ReadModel; baseUrl: string; sweeps: Readonly<{ mock: { results: readonly { type: string }[] } }>; refresh: () => void }>;

async function withConfinedDashboard<Seeded>(archive: boolean, seed: (fixture: Fixture, clock: ReturnType<typeof manualClock>) => Promise<Seeded>,
  work: (composed: Composed, seeded: Seeded, archived: readonly string[]) => Promise<void>) {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date(AT));
  const original = readHosts.createDashboardReadHost;
  const hosts: readHosts.DashboardReadLanes[] = [];
  vi.spyOn(readHosts, "createDashboardReadHost").mockImplementation(input => {
    const lanes = original(input);
    hosts.push(lanes);
    return lanes;
  });
  let runtime: ReturnType<typeof composeProfileRuntime> | undefined;
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  try {
    const { profileId } = fixture.admission.profileBinding;
    const archived = archive ? [await attachArchive(fixture, clock)] : [];
    const seeded = await seed(fixture, clock);
    await bootPerson(fixture, profileId, clock);
    const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(fixture.workspace, name));
    runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
    const active = runtime.storage.session.signIn({ ...BOUND_FIXTURE_SIGN_IN, at: AT });
    if (active.state !== "active") throw new Error("fixture sign-in refused");
    const { database } = runtime.storage.selectedContext(active.token);
    const sweeps = vi.spyOn(database.custody, "sweepOrdinaryDiagnostics");
    dashboard = await composeDashboardRuntime({ admission: machine, lifetimeLock: fixture.lifetime, repoRoot: fixture.workspace,
      profile: { runtime, token: active.token }, isolation: rebuildRuntimeIsolation, clock, env: {}, backendPortOverride: 0,
      frontendPortOverride: 0, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { spawn() { throw new Error("fixture forbids real workers"); } } });
    const lanes = hosts.find(host => host.model !== undefined);
    if (lanes?.model === undefined) throw new Error("production composition did not request the model lane");
    await work({ database, model: lanes.model, baseUrl: `http://127.0.0.1:${String(dashboard.port)}`, sweeps,
      refresh: () => lanes.refreshModel?.() }, seeded, archived);
  } finally {
    vi.restoreAllMocks();
    try { if (dashboard !== undefined) await dashboard.stop(); else await runtime?.logout.close(); }
    finally { await fixture.close(); }
  }
}

async function writePeer(composed: Composed, configFingerprint: RunEnvelopeFingerprint, seed: number) {
  const added = runRecordOf({ seed, enqueuedAt: AT });
  added.envelope.configFingerprint = configFingerprint;
  composed.database.authority.runs.enqueue(added);
  composed.refresh();
  await composed.model.whenAt(composed.database.changes.capturedChangeKey().changeLogSeq, AbortSignal.timeout(10_000));
  return added.envelope.runId;
}

it.each([false, true])("composes the dashboard over a confined run and keeps every healthy run served (archive=%s)", async archive => {
  await withConfinedDashboard(archive, seedConfinedRun, async (composed, { configFingerprint, damaged, healthy, finished, bundles }, archived) => {
    const { database, sweeps } = composed;
    expect(sweeps.mock.results.length).toBeGreaterThanOrEqual(2);
    expect(sweeps.mock.results.map(result => result.type)).not.toContain("throw");
    expect(database.authority.diagnosticBundles.get(bundles.damaged)?.availability).toBeUndefined();
    const swept = database.authority.diagnosticBundles.get(bundles.finished);
    expect(swept === undefined || swept.availability?.state === "purged").toBe(true);
    const before = { damaged, healthy: [healthy, finished, ...archived] };
    await expectModelServes(composed.model, before);
    await expectHttpServes(composed.baseUrl, before);
    const after = { damaged, healthy: [...before.healthy, await writePeer(composed, configFingerprint, 937)] };
    await expectModelServes(composed.model, after);
    await expectHttpServes(composed.baseUrl, after);
    expect(() => database.authority.runs.get(damaged)).toThrow(/Run unreadable/u);
  });
});

async function seedFinishedConfinedRun(fixture: Fixture, clock: ReturnType<typeof manualClock>) {
  const snapshot = profileSnapshot(fixture, clock);
  const healthy = runRecordOf({ seed: 938, enqueuedAt: AT });
  healthy.envelope.configFingerprint = snapshot.fingerprint;
  let damaged: string;
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path },
      { clock, credentials: boundProfileCredentials(fixture.admission) });
    writer.authority.runtimeConfig.initialize(snapshot);
    const backups = new AuthorityBackupService(fixture.admission, writer.backup, { directory: join(fixture.stateRoot, "backups", "authority") }, clock);
    expect((await backups.request({ trigger: "schema-migration", requiredGeneration: writer.getMeta().authorityGeneration })).manifests).toHaveLength(1);
    const { OBSERVED_PRESENT_WRITE_INTENT } = createAuthorityAccountingTestWorld();
    expect(writer.authority.writeIntents.recordObservedPresent(OBSERVED_PRESENT_WRITE_INTENT).state).toBe("recorded-observed-present");
    damaged = seedFinishedRunTerminalChain(writer, fixture.path).runId;
    writer.withAuthorityTransaction(repositories => {
      const workflow = personLookupDescriptor.id, pool = repositories.workerPools.get(workflow);
      if (pool === undefined) throw new Error("finished run fixture admitted no worker pool");
      expect(repositories.workerPools.plan({ workflow, expectedVersion: pool.version, desiredWorkers: 0, requestedBy: LOCAL_OPERATOR_ACTOR_ID, now: AT }).state).toBe("applied");
      for (const slot of repositories.workerSlots.active(workflow)) repositories.workerSlots.retire({ workerId: slot.workerId, now: AT });
    });
    expect(writer.authority.runs.get(damaged)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    writer.authority.runs.enqueue(healthy);
  }
  const store = storeOwner(fixture.admission, fixture.admission.profileBinding.profileId);
  const { fences } = requireStoreWitness(store, fixture.path);
  fixture.admission.release();
  fixture.machine.release();
  const reader = new DatabaseSync(fixture.path, { readOnly: true });
  let payload: string;
  try {
    payload = z.object({ payload_json: z.string() }).parse(reader.prepare("SELECT payload_json FROM run_checkpoints WHERE run_id=? AND node_id=?")
      .get(damaged, TERMINAL_CHAIN_NODE)).payload_json;
  } finally { reader.close(); }
  damageTerminalChainCheckpoint(fixture.path, payload);
  expect(withReadonlyAuthoritySnapshot(fixture.path, database =>
    provesCheckpointMismatch(database, { fences }, () => [personLookupDescriptor]))).toBe(true);
  return { configFingerprint: snapshot.fingerprint, damaged, healthy: healthy.envelope.runId };
}

async function expectFinishedHttpServes(baseUrl: string, runs: { readonly damaged: string; readonly healthy: readonly string[] }) {
  await vi.waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/v1/runs/${runs.damaged}`);
    expect(await response.text()).toContain("RUN_UNREADABLE");
    expect(response.status).toBe(409);
  }, { timeout: 10_000 });
  for (const id of runs.healthy) {
    const response = await fetch(`${baseUrl}/api/v1/runs/${id}`);
    expect(response.status, id).toBe(200);
    expect(await response.text(), id).toContain(id);
  }
}

it.each([false, true])("composes the dashboard over a confined finished run and keeps its peers served (archive=%s)", async archive => {
  await withConfinedDashboard(archive, seedFinishedConfinedRun, async (composed, { configFingerprint, damaged, healthy }, archived) => {
    const before = { damaged, healthy: [healthy, ...archived] };
    await expectFinishedHttpServes(composed.baseUrl, before);
    await expectFinishedHttpServes(composed.baseUrl, { damaged, healthy: [...before.healthy, await writePeer(composed, configFingerprint, 939)] });
    expect(() => composed.database.authority.runs.get(damaged)).toThrow(/Run unreadable/u);
  });
});
