import assert from "node:assert/strict";
import { shutdownSignalPreload } from "../../../../support/helpers/backend/shutdown-signal-observer.js";
import { startOwnedChild } from "../../../../support/helpers/owned-child.js";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { resolveConfigWithProvenance } from "../../../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../../src/backend/runs/commands/settings-service.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { StoppedAuthorityBackupManifestSchema } from "../../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { subscribeDashboardDay } from "../../../../../src/dashboard/client/subscriptions/subscription.js";
import { createDashboardTransport } from "../../../../../src/dashboard/client/transport.js";
import { hostConfigFacts } from "../../../../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, SETTINGS_SCHEMA_HASH } from "../../../../../src/models/config/settings.js";
import { ApplicationLifecycleSchema } from "../../../../../src/models/dashboard/application-lifecycle.js";
import type { DashboardDayWire } from "../../../../../src/models/dashboard/projection.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { localDatePart, systemClock } from "../../../../../src/rules/time/clock.js";
import { testProcessImport } from "../../../../support/compiled-process.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { credentialKeychainTestEnvironment } from "../../../../support/helpers/credential-keychain-fake.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";
import { seedInitialSettingsRuntimeConfig } from "../../../../support/fixtures/operator-command-fixtures.js";
import { EXECUTOR_EID } from "../../../../support/helpers/phase1f-executor-harness.js";
import { scaledMs } from "../../../../support/time-scale.js";
import { assertShutdownParentEvidence, assertShutdownTransitionClosure, assertShutdownRefusal } from "./compose.shutdown-parent-evidence.js";
import { assertShutdownRootMutation } from "../../../../support/helpers/backend/dashboard-shutdown-root-observation.js";

const CHILD = join(process.cwd(), "tests", "support", "processes", "dashboard-signal-child.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); }, 30_000);

const RESERVED_PORTS = [3938, 3939, 5174];
const CUSTODY_FAULTS = /RUNTIME_CUSTODY_UNCERTAIN|WORKER_EXIT_UNOBSERVED|custody-unproved|WORKER_SUPERVISOR_FAILED/u;

async function until<T>(read: () => T | undefined, what: string, diagnostics: () => string, timeoutMs = 60_000): Promise<T> {
  const deadline = systemClock.monotonicMs() + scaledMs(timeoutMs);
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (systemClock.monotonicMs() > deadline) throw new Error(`timed out waiting for ${what}\n${diagnostics()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") return false; throw error; }
}

type DashboardFixtureMode = "stream-close" | "stream-close-unproved" | "stream-handoff" | "transport-close" | "worker-stop" | "unclaimed-worker" | "read-lane-stuck" | "queue-day-get-overtaken" | "shutdown-note-race" | "shutdown-note-held" | "shutdown-note-foreign";

async function startDashboard(expectedExit: 0 | 1 | "SIGKILL" = 0, fault?: DashboardFixtureMode, maxWorkers?: number, capturedAt?: string) {
  const f = await createBoundProfileFixture();
  cleanups.push(() => f.close());
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  if (maxWorkers !== undefined) {
    const credentials = boundProfileCredentials(f.admission);
    const database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "signal-test" }, { clock: systemClock, credentials });
    try {
      const pair = { stateRoot: f.stateRoot, artifactRoot: f.admission.artifactRoot };
      seedInitialSettingsRuntimeConfig(database, systemClock, pair);
      const patch = { "concurrency.defaultWorkers": { set: maxWorkers } };
      const settings = createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, hostConfigFacts({}), systemClock, pair), credentials);
      const result = executeSettingsCommand({ authority: database, settings, clock: systemClock, ids: { uuid: randomUUID } }, {
        commandId: randomUUID(), family: "settings", type: "apply-settings", requestedAt: systemClock.now().toISOString(),
        requestedBy: "local-operator", source: "settings-surface", target: { expectedRevision: 1 },
        payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
      });
      assert.equal(result.state, "applied", JSON.stringify(result));
    } finally { database.close(); }
  }
  const machineRoot = f.machine.stateRoot;
  await f.closeController();
  return { machineRoot, ...await launchDashboard(f, expectedExit, fault, capturedAt) };
}

async function launchDashboard(f: Awaited<ReturnType<typeof createBoundProfileFixture>>, expectedExit: 0 | 1 | "SIGKILL" = 0, fault?: DashboardFixtureMode, capturedAt?: string) {
  const barrier = mkdtempSync(join(tmpdir(), "relay-signal-barrier-"));
  let output = "";
  const closure = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const exited = closure.promise;
  let confirmed = false;
  cleanups.push(() => {
    if (!confirmed) throw new Error("Dashboard closure unconfirmed");
    rmSync(barrier, { recursive: true, force: true });
  });
  const preload = fault?.startsWith("shutdown-note-") ? shutdownSignalPreload(CHILD) : [];
  const { child, stop } = await startOwnedChild({
    command: process.execPath, args: ["--conditions=development", "--import", testProcessImport(), ...preload, CHILD, f.workspace, barrier,
      fault ?? "normal", ...(capturedAt === undefined ? [] : [capturedAt])],
    env: credentialKeychainTestEnvironment(process.env), readyMs: scaledMs(60_000), stopMs: 5_000, skipTerm: true, expectedExit,
    async ready(processChild) {
      processChild.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      processChild.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      processChild.once("close", (code, signal) => closure.resolve({ code, signal }));
    },
    release() { confirmed = true; },
  });
  cleanups.push(stop);
  const markers = () => readdirSync(barrier);
  const history = () => {
    if (!existsSync(f.path)) return [];
    const raw = new DatabaseSync(f.path, { readOnly: true });
    try { return raw.prepare("SELECT lifecycle_json AS lifecycle FROM runs").all().map(row => String(row.lifecycle)); } finally { raw.close(); }
  };
  const spool = join(f.workspace, ".tracker", "data", "logs", "boot.jsonl");
  const diagnostics = () => JSON.stringify({
    forcedLanes: output.match(/dashboard read lane [^"\n]+/gu), output,
    spool: existsSync(spool) ? readFileSync(spool, "utf8") : undefined, markers: markers(),
    admissionEvents: (fault?.startsWith("shutdown-note-") === true) && existsSync(join(barrier, "admission-events"))
      ? readFileSync(join(barrier, "admission-events"), "utf8") : undefined,
    exitCode: child.exitCode, lifecycles: history(),
  });
  const port = Number(await until(() => /dashboard BFF listening on 127\.0\.0\.1:(\d+)/u.exec(output)?.[1], "the dashboard listener", diagnostics));
  const lockPort = Number(/LIFETIME LOCK (\d+)/u.exec(output)?.[1]);
  for (const owned of [port, lockPort]) assert.ok(Number.isInteger(owned) && owned > 0 && !RESERVED_PORTS.includes(owned), diagnostics());

  const origin = `http://127.0.0.1:${String(port)}`;
  const post = (route: string, body: unknown, credential?: string) => fetch(`${origin}/api/v1/${route}`, { method: "POST",
    headers: { origin, "content-type": "application/json", ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body) });
  const signIn = await fetch(origin + "/api/v1/profile/state");
  const signedIn = PublicProfileStateSchema.parse(await signIn.json());
  assert.equal(signedIn.state, "active", JSON.stringify(signedIn));
  const credential = signIn.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
  if (fault?.startsWith("shutdown-note-") === true) writeFileSync(join(barrier, "parent-ready"), "");
  return { f, barrier, child, exited, markers, diagnostics, post, origin, credential, port, lockPort, output: () => output };
}

function verifiedShutdownBackup(stateRoot: string) {
  const directory = join(stateRoot, "backups", "authority");
  const names = readdirSync(directory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json"));
  assert.equal(names.length, 1, JSON.stringify(readdirSync(directory)));
  const manifest = StoppedAuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(join(directory, names[0] ?? ""), "utf8")));
  assert.equal(manifest.sha256, createHash("sha256").update(readFileSync(join(directory, manifest.backupFileName))).digest("hex"));
  assert.equal(manifest.verification.quickCheck, "ok");
  return manifest;
}

async function interruptMidRun(emplIds: readonly string[], signal: "SIGINT" | "SIGHUP" = "SIGINT", again = false) {
  const { f, barrier, child, exited, markers, diagnostics, post, credential, output, lockPort } = await startDashboard(0, undefined, 1);
  const plan = StartPlanWireSchema.parse(await (await post("start-plans", { workflowId: "person-lookup", submissions: emplIds.map(emplId => ({ emplId })), dryRun: false }, credential)).json());
  assert.deepEqual(plan.refused, []);
  const started = CommandResultSchema.parse(await (await post("commands", { commandId: randomUUID(), family: "start", type: "start-run", requestedAt: systemClock.now().toISOString(),
    requestedBy: "local-operator", source: "run-start", target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints }, credential)).json());
  assert.ok(started.state === "applied" && started.workerStartup === undefined, JSON.stringify(started));

  const entered = await until(() => markers().find(name => name.startsWith("entered-")), "the run to enter its held step", diagnostics);
  const workerPid = Number(entered.slice("entered-".length));
  const runs = () => {
    const raw = new DatabaseSync(f.path, { readOnly: true });
    try {
      return raw.prepare("SELECT state, outcome, owner_worker_id AS owner, claim_generation AS generation, json_extract(lifecycle_json,'$.pause.state') AS pause, updated_at AS updatedAt FROM runs").all()
        .map(row => ({ state: String(row.state), outcome: row.outcome === null ? null : String(row.outcome), owner: row.owner === null ? null : String(row.owner),
          generation: Number(row.generation), pause: row.pause === null ? null : String(row.pause), updatedAt: String(row.updatedAt) })).toSorted((left, right) => left.state.localeCompare(right.state));
    } finally { raw.close(); }
  };
  assert.deepEqual(runs().map(run => run.state), [...emplIds.slice(1).map(() => "queued"), "running"]);

  assert.match(output(), /dashboard BFF listening on 127\.0\.0\.1:/u);
  assert.doesNotMatch(output(), /Sending worker stop|"phase":"closing transport"/u);
  assert.equal(pidAlive(workerPid), true);
  const interruptedAt = systemClock.now().toISOString();
  assert.equal(child.kill(signal), true);
  await until(() => markers().find(name => name === `stop-shutdown-${String(workerPid)}`), "the parent's worker-stop", diagnostics);
  if (again) assert.equal(child.kill(signal), true);
  await until(() => runs().every(run => run.state === "queued") || undefined, "the held run to park before its search returns", diagnostics);
  writeFileSync(join(barrier, "release"), "");
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => { deadline.reject(new Error(`dashboard did not exit\n${diagnostics()}`)); }, scaledMs(90_000));
  const exit = await Promise.race([exited, deadline.promise]).finally(() => clearTimeout(timer));

  assert.deepEqual(exit, { code: 0, signal: null }, diagnostics());
  const firstPhase = output().indexOf('"phase":"closing transport"');
  const firstStop = output().indexOf("Sending worker stop");
  assert.ok(firstPhase >= 0 && firstStop > firstPhase, "shutdown must be visible before the worker stop is sent");
  assert.doesNotMatch(output(), CUSTODY_FAULTS);
  assert.ok(markers().includes(`exit-0-${String(workerPid)}`), `the worker exits on its stop: ${diagnostics()}`);
  assert.equal(pidAlive(workerPid), false);
  const raw = new DatabaseSync(f.path, { readOnly: true });
  try { assert.equal(raw.prepare("SELECT count(*) AS count FROM write_intents").get()?.count, 0); } finally { raw.close(); }

  const manifest = verifiedShutdownBackup(f.stateRoot);
  assert.ok(manifest.createdAt > interruptedAt && runs().every(run => manifest.createdAt >= run.updatedAt), "the clean-shutdown backup follows the run's last write");
  const released = await RuntimeLifetimeLock.acquire(lockPort);
  await released.close();
  assert.equal(existsSync(join(f.workspace, ".tracker", "control", "journal.json")), false);
  return { runs: runs(), diagnostics: diagnostics() };
}

it.each(["Pause all and quit", "SIGINT"] as const)("%s closes the store and the next start resumes its queued dry run", async entry => {
  const now = systemClock.now().toISOString();
  const { f, child, exited, post, origin, credential, diagnostics, output } = await startDashboard(0, "unclaimed-worker", undefined, now);
  const plan = StartPlanWireSchema.parse(await (await post("start-plans", {
    workflowId: "separations", submissions: [{ documentNumber: "4510" }], dryRun: true,
  }, credential)).json());
  assert.deepEqual(plan.refused, []);
  const started = CommandResultSchema.parse(await (await post("commands", {
    commandId: randomUUID(), family: "start", type: "start-run", requestedAt: now,
    requestedBy: "local-operator", source: "run-start",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints,
  }, credential)).json());
  assert.equal(started.state, "applied");
  await until(() => output().includes("UNCLAIMED FIXTURE WORKER") || undefined, "the unclaimed worker to start", diagnostics);
  const state = ApplicationLifecycleSchema.parse(await (await fetch(`${origin}/api/v1/application-lifecycle`,
    { headers: { "x-relay-session": credential } })).json());
  assert.equal(state.state, "ready");
  assert.equal(state.targets.length, 1);
  assert.equal(state.targets[0]?.pauseUnavailable, false);
  const targets = state.targets.map(({ runId, expectedVersion }) => ({ runId, expectedVersion }));
  const [target] = targets; assert.ok(target);
  if (entry === "Pause all and quit") {
    const quit = await post("commands", { commandId: randomUUID(), requestedAt: now,
      requestedBy: "local-operator", source: "dashboard", family: "application", type: "pause-all-and-quit",
      target: { runtimeGeneration: state.runtimeGeneration }, payload: { targets, confirmed: true } }, credential);
    const quitResult: unknown = await quit.json();
    assert.equal(quit.status, 200, JSON.stringify(quitResult));
    assert.equal(CommandResultSchema.parse(quitResult).state, "applied", JSON.stringify(quitResult));
  } else assert.equal(child.kill("SIGINT"), true);
  assert.deepEqual(await exited, { code: 0, signal: null }, diagnostics());
  assert.match(output(), /"phase":"closing store"/u);
  assert.match(output(), /"phase":"done"/u);
  const readRun = () => {
    using database = new DatabaseSync(f.path, { readOnly: true });
    return database.prepare(`SELECT pause_state, version, dry_run,
      json_extract(lifecycle_json,'$.pause.origin') AS origin FROM runs WHERE id=?`).get(target.runId);
  };
  const stopped = readRun(); assert.ok(stopped);
  assert.equal(stopped.pause_state, "paused");
  assert.equal(stopped.origin, "shutdown");
  assert.equal(stopped.dry_run, 1);

  const restarted = await launchDashboard(f, 0, "unclaimed-worker", now);
  try {
    const readback = ApplicationLifecycleSchema.parse(await (await fetch(`${restarted.origin}/api/v1/application-lifecycle`,
      { headers: { "x-relay-session": restarted.credential } })).json());
    assert.equal(readback.state, "ready");
    assert.equal(readback.runtimeGeneration, state.runtimeGeneration + 1);
    assert.deepEqual(readback.targets.map(({ runId, pause }) => ({ runId, pause })),
      [{ runId: target.runId, pause: undefined }]);
    const resumed = readRun(); assert.ok(resumed);
    assert.equal(resumed.pause_state, null);
    assert.equal(resumed.dry_run, 1);
    assert.equal(resumed.version, Number(stopped.version) + 1);
    using database = new DatabaseSync(f.path, { readOnly: true });
    const journal = database.prepare(`SELECT json_extract(outcome_json,'$.result.appliedVersion') AS version FROM commands
      WHERE family='run-lifecycle' AND state='succeeded' AND json_extract(request_json,'$.operation')='resume'
        AND json_extract(outcome_json,'$.result.runId')=?`).all(target.runId);
    assert.deepEqual(journal.map(row => row.version), [resumed.version]);
  } finally {
    restarted.child.kill("SIGINT");
    assert.deepEqual(await restarted.exited, { code: 0, signal: null }, restarted.diagnostics());
  }
}, 180_000);

it("Ctrl+C parks the in-flight run at its next step boundary, then the observed worker exit and a verified clean-shutdown backup end the dashboard with exit 0", async () => {
  const { runs, diagnostics } = await interruptMidRun([EXECUTOR_EID]);
  assert.deepEqual(runs.map(({ state, outcome, owner, generation, pause }) => ({ state, outcome, owner, generation, pause })),
    [{ state: "queued", outcome: null, owner: null, generation: 1, pause: "paused" }], diagnostics);
}, 180_000);

it("Ctrl+C stops the worker at its parked run: the next queued run is never claimed and the dashboard still exits 0 with a verified backup", async () => {
  const { runs, diagnostics } = await interruptMidRun([EXECUTOR_EID, String(Number(EXECUTOR_EID) + 1)]);
  assert.deepEqual(runs.map(({ state, outcome, owner, generation, pause }) => ({ state, outcome, owner, generation, pause })).toSorted((left, right) => left.generation - right.generation),
    [{ state: "queued", outcome: null, owner: null, generation: 0, pause: "paused" }, { state: "queued", outcome: null, owner: null, generation: 1, pause: "paused" }], diagnostics);
}, 180_000);

it.skipIf(process.platform === "win32")("closing the terminal stops like Ctrl+C: a second SIGHUP during the stop still ends with exit 0 and a verified clean-shutdown backup", async () => {
  const { runs, diagnostics } = await interruptMidRun([EXECUTOR_EID], "SIGHUP", true);
  assert.deepEqual(runs.map(({ state, outcome, owner, pause }) => ({ state, outcome, owner, pause })),
    [{ state: "queued", outcome: null, owner: null, pause: "paused" }], diagnostics);
}, 180_000);

it("starts a worker for a same-day unclaimed run after a dashboard crash and restart", async () => {
  const now = systemClock.now().toISOString();
  const first = await startDashboard("SIGKILL", "unclaimed-worker", undefined, now);
  const plan = StartPlanWireSchema.parse(await (await first.post("start-plans", {
    workflowId: "person-lookup", submissions: [{ emplId: EXECUTOR_EID }], dryRun: false,
  }, first.credential)).json());
  assert.deepEqual(plan.refused, []);
  const started = CommandResultSchema.parse(await (await first.post("commands", {
    commandId: randomUUID(), family: "start", type: "start-run", requestedAt: now, requestedBy: "local-operator", source: "run-start",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints,
  }, first.credential)).json());
  assert.ok(started.state === "applied", JSON.stringify(started));
  const run = started.affectedTargets.find(target => target.family === "run");
  assert.ok(run?.family === "run");
  await until(() => first.output().includes("UNCLAIMED FIXTURE WORKER") || undefined, "the original worker to spawn", first.diagnostics);
  assert.equal(first.child.kill("SIGKILL"), true);
  assert.deepEqual(await first.exited, { code: null, signal: "SIGKILL" }, first.diagnostics());

  const standing = () => {
    const db = new DatabaseSync(first.f.path, { readOnly: true });
    try {
      const row = db.prepare("SELECT state, pause_state, claim_generation, owner_worker_id FROM runs WHERE id=?").get(run.runId);
      assert.ok(row);
      return { ...row };
    } finally { db.close(); }
  };
  assert.deepEqual(standing(), { state: "queued", pause_state: null, claim_generation: 0, owner_worker_id: null });
  const restarted = await launchDashboard(first.f, 0, undefined, now);
  try {
    await until(() => restarted.markers().find(name => name.startsWith("entered-")), "the replacement worker to enter the retained run", restarted.diagnostics);
    assert.deepEqual(standing(), { state: "running", pause_state: null, claim_generation: 1, owner_worker_id: "person-lookup-worker-1" });
  } finally {
    writeFileSync(join(restarted.barrier, "release"), "");
    restarted.child.kill("SIGINT");
    assert.deepEqual(await restarted.exited, { code: 0, signal: null }, restarted.diagnostics());
  }
}, 180_000);

async function startIdleWorkers(post: Awaited<ReturnType<typeof startDashboard>>["post"], credential: string, count: number) {
  const result = CommandResultSchema.parse(await (await post("commands", { commandId: randomUUID(), requestedAt: systemClock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "worker-browser", type: "plan-worker-count",
    target: { workflowId: "person-lookup", expectedVersion: 0 }, payload: { desiredWorkers: count } }, credential)).json());
  assert.equal(result.state, "applied", JSON.stringify(result));
}

it("an idle Person Lookup worker claims and starts a task within two seconds of admission", async () => {
  const { f, barrier, child, exited, markers, post, origin, credential, diagnostics } = await startDashboard(0, "queue-day-get-overtaken");
  const headers = { "x-relay-session": credential };
  let queue: DashboardDayWire | undefined;
  let streamStatus: number | undefined;
  let streamFailure: Error | undefined;
  let stream: { close(): void } | undefined;
  const transport = createDashboardTransport({ baseUrl: origin, profileHeaders: () => headers, async fetchImpl(url, init) {
    const response = await fetch(url, init);
    streamStatus = response.status;
    return response;
  } });
  try {
    using dashboard = new DatabaseSync(join(f.stateRoot, "dashboard.db"), { readOnly: true });
    using timeline = new DatabaseSync(join(f.stateRoot, "timeline.db"), { readOnly: true });
    const plan = StartPlanWireSchema.parse(await (await post("start-plans", {
      workflowId: "person-lookup", submissions: [{ emplId: EXECUTOR_EID }], dryRun: false,
    }, credential)).json());
    assert.deepEqual(plan.refused, []);
    await startIdleWorkers(post, credential, 1);
    const idle = dashboard.prepare("SELECT 1 FROM debug_events WHERE json_extract(payload_json,'$.payload.event.reason')='worker-idle' LIMIT 1");
    await until(() => idle.get(), "the worker to finish its empty claim", diagnostics);

    const started = CommandResultSchema.parse(await (await post("commands", {
      commandId: randomUUID(), family: "start", type: "start-run", requestedAt: systemClock.now().toISOString(),
      requestedBy: "local-operator", source: "run-start",
      target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
      payload: plan.fingerprints,
    }, credential)).json());
    assert.equal(started.state, "applied", JSON.stringify(started));
    const run = started.affectedTargets.find(target => target.family === "run");
    assert.ok(run);
    const milestone = timeline.prepare(`SELECT MIN(occurred_at) AS instant FROM timeline_events
      WHERE run_id=? AND kind=? AND (? != 'span.started' OR json_extract(payload_json,'$.payload.event.kind')='task')`);
    const at = (kind: string) => {
      const instant = milestone.get(run.runId, kind, kind)?.instant;
      return typeof instant === "string" ? instant : undefined;
    };
    const status = () => queue?.queueSurfaces.find(row => row.runId === run.runId)?.status;
    const observeQueue = (queuedAt: string) => subscribeDashboardDay({
      day: localDatePart(new Date(queuedAt)), transport,
      onDay: value => { queue = value; },
      onState: state => { if (state.state === "stopped" && state.error !== undefined) streamFailure = state.error; },
      schedule: () => { streamFailure = new Error("Queue day stream requested a reconnect"); return () => undefined; },
    });
    const firstTask = await until(() => {
      if (streamFailure !== undefined) throw streamFailure;
      if (streamStatus !== undefined) assert.equal(streamStatus, 200);
      const queuedAt = at("run.queued");
      if (stream === undefined && queuedAt !== undefined && markers().some(name => name.startsWith("entered-"))) stream = observeQueue(queuedAt);
      return status() === "running" ? at("span.started") : undefined;
    }, "the held first task and running Queue row", diagnostics, 40_000);
    const queued = at("run.queued"), claimed = at("run.claimed");
    assert.ok(queued !== undefined && claimed !== undefined);
    const claimMs = Date.parse(claimed) - Date.parse(queued);
    const firstTaskMs = Date.parse(firstTask) - Date.parse(queued);
    const timing = JSON.stringify({ queued, claimed, firstTask, claimMs, firstTaskMs });
    assert.ok(0 <= claimMs && claimMs <= firstTaskMs && firstTaskMs <= 2_000, timing);

    assert.equal(streamStatus, 200, timing);
    assert.equal(status(), "running", timing);
    process.stdout.write(`Person Lookup startup ${timing}\n`);
  } finally {
    stream?.close();
    writeFileSync(join(barrier, "release"), "");
    child.kill("SIGINT");
    assert.deepEqual(await exited, { code: 0, signal: null }, diagnostics());
  }
}, 180_000);

it.skipIf(process.platform === "win32")("one terminal SIGINT drains two idle worker children and logs every shutdown phase through exit 0", async () => {
  const { f, child, post, origin, credential, markers, diagnostics, exited, output } = await startDashboard();
  await startIdleWorkers(post, credential, 2);
  assert.ok(child.pid);
  const stream = await fetch(`${origin}/events/v1?topics=dashboard-day:2026-11-05`, { headers: { "x-relay-session": credential } });
  assert.equal(stream.status, 200);
  {
    using dashboard = new DatabaseSync(join(f.stateRoot, "dashboard.db"), { readOnly: true });
    const idle = dashboard.prepare("SELECT count(DISTINCT worker_id) AS count FROM debug_events WHERE json_extract(payload_json,'$.payload.event.reason')='worker-idle'");
    await until(() => idle.get()?.count === 2 || undefined, "both workers to finish their empty claims", diagnostics, 20_000);
  }
  process.kill(child.pid, "SIGSTOP");
  try {
    process.kill(-child.pid, "SIGINT");
    const exits = await until(() => {
      const observed = markers().filter(name => name.startsWith("exit-"));
      return observed.some(name => !name.startsWith("exit-0-")) || observed.length === 2 ? observed : undefined;
    }, "both workers to finish the terminal interrupt", diagnostics, 10_000);
    assert.equal(exits.filter(name => name.startsWith("exit-0-")).length, 2, diagnostics());
  } finally { process.kill(child.pid, "SIGCONT"); }
  let dashboardExit: Awaited<typeof exited> | undefined;
  void exited.then(result => { dashboardExit = result; });
  assert.deepEqual(await until(() => dashboardExit, "dashboard exit after the terminal interrupt", diagnostics, 30_000),
    { code: 0, signal: null }, diagnostics());
  assert.equal(markers().filter(name => name.startsWith("exit-0-")).length, 2, diagnostics());
  assert.deepEqual([...output().matchAll(/"message":"dashboard shutdown","phase":"([^"]+)"/gu)].map(match => match[1]),
    ["closing transport", "stopping workers", "closing store", "backing up", "done"], diagnostics());
  assert.doesNotMatch(output(), /unhandled-rejection|UnhandledPromiseRejection/iu);
  assert.doesNotMatch(output(), CUSTODY_FAULTS);
  using state = new DatabaseSync(f.path, { readOnly: true });
  assert.equal(state.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('timeline_events','debug_events')").get(), undefined, diagnostics());
  using timeline = new DatabaseSync(join(f.stateRoot, "timeline.db"), { readOnly: true });
  const manifest = verifiedShutdownBackup(f.stateRoot);
  assert.ok("logFiles" in manifest && manifest.logFiles !== undefined, diagnostics());
  const backupPath = join(f.stateRoot, "backups", "authority", `${manifest.backupFileName}.timeline.db`);
  assert.equal(createHash("sha256").update(readFileSync(backupPath)).digest("hex"), manifest.logFiles.timeline.sha256, diagnostics());
  using backup = new DatabaseSync(backupPath, { readOnly: true });
  const workerEnds = "SELECT id, payload_json FROM timeline_events WHERE kind='span.ended' AND json_extract(payload_json,'$.payload.event.kind')='worker' ORDER BY cursor";
  const ended = timeline.prepare(workerEnds).all();
  assert.equal(ended.length, 2, diagnostics());
  assert.deepEqual(backup.prepare(workerEnds).all(), ended, diagnostics());
}, 180_000);

it("keeps working after its output closes and still quits with a verified clean-shutdown backup", async () => {
  const now = systemClock.now().toISOString();
  const { f, child, exited, post, credential, diagnostics, lockPort } = await startDashboard(0, "unclaimed-worker", undefined, now);
  child.stdout.destroy();
  child.stderr.destroy();
  const plan = StartPlanWireSchema.parse(await (await post("start-plans", {
    workflowId: "separations", submissions: [{ documentNumber: "4510" }], dryRun: true,
  }, credential)).json());
  assert.deepEqual(plan.refused, []);
  const started = CommandResultSchema.parse(await (await post("commands", {
    commandId: randomUUID(), family: "start", type: "start-run", requestedAt: now,
    requestedBy: "local-operator", source: "run-start",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints,
  }, credential)).json());
  assert.equal(started.state, "applied");
  assert.equal(child.kill("SIGINT"), true);
  assert.deepEqual(await exited, { code: 0, signal: null }, diagnostics());
  verifiedShutdownBackup(f.stateRoot);
  const released = await RuntimeLifetimeLock.acquire(lockPort);
  await released.close();
}, 180_000);

it("Ctrl+C cancels a stream awaiting its first projection fold, backs up and releases the lifetime port", async () => {
  const { f, child, exited, output, diagnostics, origin, credential, lockPort } = await startDashboard(0, "stream-handoff");
  const stream = fetch(`${origin}/events/v1?topics=dashboard-day:2026-11-29`, { headers: { "x-relay-session": credential } })
    .then(async response => { await response.body?.cancel(); return response.status; }, () => "disconnected");
  await until(() => output().includes("Stream handoff waiting for projection fold") || undefined, "the pending stream handoff", diagnostics);
  assert.equal(child.kill("SIGINT"), true);
  let exit: Awaited<typeof exited> | undefined;
  void exited.then(result => { exit = result; });
  assert.deepEqual(await until(() => exit, "dashboard exit after canceling the stream handoff", diagnostics, 30_000),
    { code: 0, signal: null }, diagnostics());
  assert.equal(await stream, "disconnected");
  assert.match(output(), /"phase":"backing up"/u);
  assert.match(output(), /"phase":"done"/u);
  verifiedShutdownBackup(f.stateRoot);
  const released = await RuntimeLifetimeLock.acquire(lockPort);
  await released.close();
}, 180_000);

it("Ctrl+C cancels a held notification read, terminates the stuck model worker and releases both ports", async () => {
  const { f, child, exited, output, diagnostics, port, lockPort } = await startDashboard(1, "read-lane-stuck");
  await until(() => {
    assert.doesNotMatch(output(), /Model lane never went quiet/u);
    return output().includes("Notification source read held") || undefined;
  }, "the pending notification read", diagnostics);
  assert.equal(child.kill("SIGINT"), true);
  let exit: Awaited<typeof exited> | undefined;
  void exited.then(result => { exit = result; });
  await until(() => output().includes("Model worker exit 1") || undefined, "forced model worker exit", diagnostics, 10_000);
  assert.match(output(), /Model worker close held/u);
  assert.deepEqual(await until(() => exit, "dashboard exit after terminating the model worker", diagnostics, 30_000),
    { code: 1, signal: null }, diagnostics());
  assert.deepEqual([...output().matchAll(/"message":"dashboard shutdown","phase":"([^"]+)"/gu)].map(match => match[1]),
    ["closing transport", "stopping workers", "closing store", "backing up", "done"], diagnostics());
  const spool = readFileSync(join(f.workspace, ".tracker", "data", "logs", "boot.jsonl"), "utf8");
  assert.match(spool, /"reason":"read-lane-force-terminated"/u);
  assert.doesNotMatch(spool + output(), /unhandled-rejection|uncaught-exception/iu);
  verifiedShutdownBackup(f.stateRoot);
  for (const releasedPort of [port, lockPort]) {
    const released = await RuntimeLifetimeLock.acquire(releasedPort);
    assert.equal(released.port, releasedPort);
    await released.close();
  }
}, 180_000);

it.each(["stream-close", "transport-close", "worker-stop"] as const)("Ctrl+C completes the verified backup before exiting 1 after %s fails", async fault => {
  const { child, exited, output, diagnostics, f, lockPort, post, credential } = await startDashboard(1, fault);
  if (fault === "worker-stop") await startIdleWorkers(post, credential, 1);
  assert.equal(child.kill("SIGINT"), true);
  const exit = await exited;
  assert.deepEqual([...output().matchAll(/"message":"dashboard shutdown","phase":"([^"]+)"/gu)].map(match => match[1]),
    ["closing transport", "stopping workers", "closing store", "backing up", "done"], diagnostics());
  assert.deepEqual(exit, { code: 1, signal: null }, diagnostics());
  const spool = readFileSync(join(f.workspace, ".tracker", "data", "logs", "boot.jsonl"), "utf8");
  assert.ok(spool.includes(`"reason":"${fault}"`), diagnostics());
  assert.match(spool, /TypeError/u);
  assert.doesNotMatch(spool + output(), /unhandled-rejection|uncaught-exception|private synthetic shutdown detail/iu);
  verifiedShutdownBackup(f.stateRoot);
  const released = await RuntimeLifetimeLock.acquire(lockPort);
  await released.close();
}, 180_000);

it("Ctrl+C refuses store release and backup when the stream close rejects before disposing subscriptions", async () => {
  const { child, output, exited, diagnostics, f } = await startDashboard(1, "stream-close-unproved");
  assert.equal(child.kill("SIGINT"), true);
  assert.deepEqual(await exited, { code: 1, signal: null }, diagnostics());
  assert.deepEqual([...output().matchAll(/"message":"dashboard shutdown","phase":"([^"]+)"/gu)].map(match => match[1]),
    ["closing transport", "stopping workers"], diagnostics());
  assert.match(output(), /Stream close refused with admission and lifetime held/u);
  const backups = join(f.stateRoot, "backups", "authority");
  assert.ok(!existsSync(backups) || !readdirSync(backups).some(name => name.endsWith(".shutdown.sqlite.manifest.json")));
});

async function shutdownRaceScenario(held: boolean, foreign = false) {
  const fault = foreign ? "shutdown-note-foreign" : held ? "shutdown-note-held" : "shutdown-note-race";
  const { machineRoot, barrier, child, exited, output, diagnostics, lockPort } = await startDashboard(foreign ? 1 : 0, fault);
  using _release = { [Symbol.dispose]() { writeFileSync(join(barrier, "registry-release"), ""); } };
  await until(() => existsSync(join(barrier, "registry-reading")) || undefined, "the after-grant registry read", diagnostics, 10_000);
  assert.deepEqual(readFileSync(join(barrier, "admission-events"), "utf8").trim().split("\n").map((line): unknown => JSON.parse(line)), [
    { kind: "sent", category: "lock" }, { kind: "sent", category: "grant" },
    { kind: "received", category: "request-admission" },
    { kind: "barrier", parentReadyBeforeSample: true, reading: true },
  ], diagnostics());
  assert.deepEqual(JSON.parse(readFileSync(join(barrier, "registry-reading"), "utf8")), {
    parentReadyBeforeSample: true, rootSampled: true, rootUnchangedBeforeHold: true, machineLockAbsent: true,
  }, diagnostics());
  if (foreign) writeFileSync(join(machineRoot, "foreign-root-member"), "synthetic foreign change");
  if (held) {
    writeFileSync(join(barrier, "hold-update"), "");
    await until(() => existsSync(join(barrier, "update-held")) || undefined, "the genuine failed installer hold", diagnostics, 10_000);
  }
  assert.equal(child.kill("SIGINT"), true);
  await until(() => existsSync(join(barrier, "note-observed")) || undefined, "the real shutdown note publication", diagnostics, 10_000);
  assert.deepEqual(JSON.parse(readFileSync(join(barrier, "note-observed"), "utf8")), {
    rootMembershipChanged: false, rootMetadataChanged: false, readRootMembershipChanged: foreign, readRootMetadataChanged: foreign,
    historicalRootNoteAbsent: true, historicalProfileNoteAbsent: true, pendingStageAbsent: true, registryUnchanged: true,
    publicationAbsent: true, shutdownNotePublished: process.platform !== "win32", reading: true,
  }, diagnostics());
  writeFileSync(join(barrier, "registry-release"), "");
  let exit: Awaited<typeof exited> | undefined;
  void exited.then(result => { exit = result; });
  await until(() => exit, "dashboard exit after the registry observation", diagnostics, 90_000);
  assert.ok(existsSync(join(barrier, "admission-closed")), diagnostics());
  assertShutdownParentEvidence(barrier, held);
  if (foreign) {
    assertShutdownRefusal(barrier, exit, output());
    return;
  }
  if (held) {
    assert.deepEqual(JSON.parse(readFileSync(join(barrier, "admission-closed"), "utf8")), {
      helpers: 1, owned: 1, closed: 1, sent: ["lock", "grant", "cancel"], received: ["request-admission", "ready"],
      exit: { code: 0, signal: null }, healthUnchanged: true, generationUnchanged: true, notificationsUnchanged: true,
      writesUnchanged: true, witnessUnchanged: true, pinAndImageUnchanged: true, witnessLockAbsent: true,
    }, diagnostics());
    assert.deepEqual(readFileSync(join(barrier, "admission-events"), "utf8").trim().split("\n").map((line): unknown => JSON.parse(line)), [
      { kind: "sent", category: "lock" }, { kind: "sent", category: "grant" },
      { kind: "received", category: "request-admission" },
      { kind: "barrier", parentReadyBeforeSample: true, reading: true }, { kind: "sent", category: "cancel" },
      { kind: "received", category: "ready" },
      { kind: "close", cleanExit: true, noSignal: true, snapshotCompared: true,
        healthUnchanged: true, generationUnchanged: true, notificationsUnchanged: true, writesUnchanged: true,
        witnessUnchanged: true, pinAndImageUnchanged: true, witnessLockAbsent: true },
    ], diagnostics());
  } else assertShutdownTransitionClosure(barrier);
  assert.deepEqual(exit, { code: 0, signal: null }, diagnostics());
  assert.doesNotMatch(output(), /dashboardStopOrigins|unhandled-rejection|uncaught-exception|UnhandledPromiseRejection/iu);
  assert.doesNotMatch(output(), CUSTODY_FAULTS);
  assert.match(output(), /"phase":"done"/u);
  const released = await RuntimeLifetimeLock.acquire(lockPort);
  await released.close();
}

it("Ctrl+C cancels health admission cleanly with a strict control shutdown note and unchanged historical roots during the registry read",
  () => shutdownRaceScenario(false), 180_000);
it("Ctrl+C preserves the failed installer admission hold and all original store equality assertions",
  () => shutdownRaceScenario(true), 180_000);
it("Ctrl+C propagates a foreign root registry refusal with helper closure and retained custody",
  () => shutdownRaceScenario(false, true), 180_000);
it.each(["membership", "metadata"] as const)("diagnoses an actual %s change at the historical shutdown root", assertShutdownRootMutation);
