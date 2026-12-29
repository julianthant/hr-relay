import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Server } from "node:http";
import { join } from "node:path";
import sqlite, { DatabaseSync } from "node:sqlite";
import { readMetaRow } from "../../../src/backend/storage/sqlite/authority-connection.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { changeLogHighWater } from "../../../src/backend/storage/sqlite/authority-change-admission.js";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { mock } from "node:test";
import { Worker } from "node:worker_threads";
import { DashboardStreamHub } from "../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { dashboardStopOrigins } from "../helpers/backend/dashboard-stop-origins.js";
import { installProcessCrashHandlers } from "../../../src/backend/app/bootstrap/process-crash.js";
import { composeDashboardApplication } from "../../../src/backend/app/composition/dashboard/compose.js";
import { startRebuildRuntime } from "../../../src/backend/app/composition/runtime-composition.js";
import { initializeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeCustodyUncertainError } from "../../../src/backend/storage/maintenance/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { RunQueueProjection } from "../../../src/backend/runs/projections/run-queue-projection.js";
import { profileBrowserClosure } from "../../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireDashboardEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { capturedInstantClock, systemClock } from "../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../fixtures/preflight-seams.js";
import { fixtureWorkerLaunch } from "../helpers/backend/dashboard-child-world.js";
import { scriptedWorkerSpawner } from "../helpers/backend/fake-worker-port.js";
import { shutdownPhase, verifyShutdownConnection } from "../helpers/backend/shutdown-signal-observer.js";
import { installFailedUpdateHold } from "../helpers/backend/shutdown-update-hold.js";
import { installShutdownNoteRace } from "../helpers/backend/dashboard-shutdown-note-race.js";

const [workspace, barrier, fault, capturedAt] = process.argv.slice(2);
if (workspace === undefined || barrier === undefined) throw new Error("dashboard-signal-child requires <workspace> <barrier>");
const shutdownRace = fault?.startsWith("shutdown-note-") === true;
const observed: { lastAuthority?: AuthorityDatabase } = {};
using _updateHold = fault === "shutdown-note-held" ? installFailedUpdateHold(barrier, () => observed.lastAuthority) : undefined;
if (shutdownRace) {
  assert.ok(DatabaseSync === sqlite.DatabaseSync, "shutdown-observer-named-constructor-required");
  verifyShutdownConnection(() => {
    using fresh = new DatabaseSync(":memory:");
    fresh.exec("SELECT 1");
  });
}
if (fault === "fail-run-insert") {
  const prepare = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).prepare.value;
  if (prepare === undefined) throw new Error("Missing SQLite prepare");
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
    if (args[0].startsWith("INSERT INTO runs (")) {
      DatabaseSync.prototype.prepare = prepare;
      this.exec("CREATE TEMP TRIGGER fail_start BEFORE INSERT ON main.runs BEGIN SELECT RAISE(ABORT, 'synthetic-start-failure'); END");
    }
    return prepare.apply(this, args);
  };
}
const queueDayGet = new AsyncLocalStorage<true>();
let replayWorkerActivity: (() => void) | undefined;
if (fault === "queue-day-get-overtaken") {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the projection receiver.
  const serveDay = RunQueueProjection.prototype.servedDashboardDay;
  mock.method(RunQueueProjection.prototype, "servedDashboardDay", function (this: RunQueueProjection, ...args: Parameters<typeof serveDay>) {
    return queueDayGet.run(true, () => serveDay.apply(this, args));
  });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the worker receiver.
  const postMessage = Worker.prototype.postMessage;
  mock.method(Worker.prototype, "postMessage", function (this: Worker, message: unknown, transfer?: Parameters<Worker["postMessage"]>[1]) {
    postMessage.call(this, message, transfer);
    if (queueDayGet.getStore() !== true || typeof message !== "object" || message === null
      || !("kind" in message) || (message.kind !== "model-open" && message.kind !== "model-touch")
      || !("key" in message) || typeof message.key !== "string" || !message.key.startsWith("queue-day:")) return;
    if (replayWorkerActivity === undefined) throw new Error("queue-day fixture has no worker activity to replay");
    queueDayGet.exit(replayWorkerActivity);
  });
}
if (fault === "journey") {
  const damage = join(barrier, "damage-ending");
  const prepare = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).prepare.value;
  if (prepare === undefined) throw new Error("Missing SQLite prepare");
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
    if (args[0].startsWith("UPDATE database_states SET authority_generation=") && existsSync(damage)) {
      const result = prepare.call(this, `UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck')
        WHERE id=? AND status='parked' AND json_extract(payload_json,'$.recheck.commandId') IN
          (SELECT command_id FROM command_audits WHERE json_extract(payload_json,'$.request.type')='fail-read-back')`).run(readFileSync(damage, "utf8"));
      if (result.changes === 1) DatabaseSync.prototype.prepare = prepare;
    }
    return prepare.apply(this, args);
  };
}
function shutdownAuthoritySnapshot(path: string) {
  using database = new DatabaseSync(path, { readOnly: true });
  const rows = (table: string) => JSON.stringify(database.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  database.exec("BEGIN");
  try {
    const meta = readMetaRow(database);
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => {
      if (typeof row.name !== "string") throw new Error("shutdown-snapshot-table-name-required");
      const quoted = '"' + row.name.replaceAll('"', '""') + '"';
      return [row.name, database.prepare(`SELECT * FROM ${quoted}`).all().map(value => JSON.stringify(value)).sort()];
    });
    const snapshot = { tables: JSON.stringify(tables), health: rows("notification_states"), generation: meta.authority_generation, meta,
      notifications: rows("notifications"), writes: [rows("write_intents"), rows("write_attempts")].join("\n"),
      changes: JSON.stringify(database.prepare("SELECT * FROM authority_changes ORDER BY seq").all()), high: changeLogHighWater(database),
      commands: rows("commands"), audits: rows("command_audits"), runs: rows("runs"), workers: rows("worker_slots") };
    database.exec("COMMIT");
    return snapshot;
  } finally { if (database.isTransaction) database.exec("ROLLBACK"); }
}
let workerSpawns = 0;
function observeShutdownParentTransactions<Image>(capture: () => Image) {
  let active = false;
  const transactions: { before: Image; after?: Image; admissionBefore?: ReturnType<AuthorityDatabase["authority"]["runs"]["admission"]>;
    admissionAfter?: ReturnType<AuthorityDatabase["authority"]["runs"]["admission"]>; runtimeGeneration?: number; profileId?: string }[] = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the authority database receiver.
  const original = AuthorityDatabase.prototype.withAuthorityTransaction;
  mock.method(AuthorityDatabase.prototype, "withAuthorityTransaction", function<Result>(this: AuthorityDatabase,
    work: (repositories: AuthorityRepositories) => Result): Result {
    observed.lastAuthority = this;
    const run: AuthorityDatabase["withAuthorityTransaction"] = original.bind(this);
    if (!active || this.hasOpenTransaction()) return run(work);
    const transaction: typeof transactions[number] = { before: capture() };
    transactions.push(transaction);
    const result = run(repositories => {
      transaction.admissionBefore = repositories.runs.admission();
      transaction.runtimeGeneration = repositories.runtimeConfig.get()?.generation;
      transaction.profileId = this.getMeta().profileId;
      const outcome = work(repositories);
      transaction.admissionAfter = repositories.runs.admission();
      return outcome;
    });
    transaction.after = capture();
    return result;
  });
  return { start() {
    shutdownPhase.active = true;
    appendFileSync(join(barrier, "parent-native-events"), JSON.stringify({ kind: "interval-open" }) + "\n");
    active = true;
  }, finish() {
    appendFileSync(join(barrier, "parent-native-events"), JSON.stringify({ kind: "interval-closed" }) + "\n");
    shutdownPhase.active = false;
    active = false;
    return { transactions, workerSpawns };
  } };
}
const QUIET_ACTIVE_MS = 5, QUIET_SAMPLES = 5, MAX_QUIET_SAMPLES = 300;
function announceWhenQuiet(worker: Worker): void {
  let previous = worker.performance.eventLoopUtilization().active, quietSamples = 0, samples = 0;
  const timer = setInterval(() => {
    const active = worker.performance.eventLoopUtilization().active;
    quietSamples = Math.abs(active - previous) < QUIET_ACTIVE_MS ? quietSamples + 1 : 0;
    previous = active;
    samples++;
    if (quietSamples < QUIET_SAMPLES && samples < MAX_QUIET_SAMPLES) return;
    clearInterval(timer);
    process.stdout.write(quietSamples >= QUIET_SAMPLES ? "Notification source read held\n" : "Model lane never went quiet\n");
  }, 100);
  worker.once("exit", () => { clearInterval(timer); });
}
if (fault === "read-lane-stuck") {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the worker receiver.
  const postMessage = Worker.prototype.postMessage;
  const modelWorkers = new WeakSet<Worker>();
  mock.method(Worker.prototype, "postMessage", function (this: Worker, message: unknown, transfer?: Parameters<Worker["postMessage"]>[1]) {
    if (typeof message === "object" && message !== null && "kind" in message) {
      if (message.kind === "model-open" && "key" in message && message.key === "notifications") {
        if (!modelWorkers.has(this)) {
          modelWorkers.add(this);
          this.once("exit", code => process.stdout.write(`Model worker exit ${String(code)}\n`));
          announceWhenQuiet(this);
        }
        return;
      }
      if (modelWorkers.has(this) && message.kind === "close") {
        process.stdout.write("Model worker close held\n");
        return;
      }
    }
    postMessage.call(this, message, transfer);
  });
}
if (fault === "stream-handoff") {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the projection receiver.
  const requestDay = RunQueueProjection.prototype.requestDashboardDay;
  mock.method(RunQueueProjection.prototype, "requestDashboardDay", function (this: RunQueueProjection, ...args: Parameters<typeof requestDay>) {
    const read = requestDay.apply(this, args);
    if (args[0] !== "2026-11-29" || args[1]?.initialSnapshot !== true) return read;
    return Promise.resolve(read).then(day => ({
      ...day, facts: { ...day.facts, position: this.position() + 10_000 }, foldedHere: false,
      current() {
        const current = day.current();
        if (current) process.stdout.write("Stream handoff waiting for projection fold\n");
        return current;
      },
    }));
  });
}
if (fault === "stream-close" || fault === "stream-close-unproved" || fault === "transport-close") {
  process.once("SIGINT", () => {
    if (fault !== "transport-close") {
      mock.method(DashboardStreamHub.prototype, "close", async function (this: DashboardStreamHub) {
        mock.restoreAll();
        if (fault === "stream-close") this.close();
        throw new TypeError("private synthetic shutdown detail");
      });
    } else {
      mock.method(Server.prototype, "close", function (this: Server, callback?: (error?: Error) => void) {
        mock.restoreAll();
        return this.close(error => callback?.(error ?? new TypeError("private synthetic shutdown detail")));
      });
    }
  });
}
function observeRefusal(directory: string) {
  const failures = new Map<"runtime" | "race" | "lifetime", unknown>();
  function record(phase: "handled-refusal" | "monitor-rejection" | "monitor-exception" | "rejection-event", reason: unknown) {
    const same = (key: "runtime" | "race" | "lifetime") => failures.has(key) && failures.get(key) === reason;
    const evidence = JSON.stringify({
      phase, runtimeFailed: failures.has("runtime"), raceFailed: failures.has("race"), lifetimeFailed: failures.has("lifetime"),
      sameRuntime: same("runtime"), sameRace: same("race"), sameLifetime: same("lifetime"),
    });
    process.once("exit", () => appendFileSync(join(directory, "admission-events"), evidence + "\n"));
  }
  process.once("uncaughtExceptionMonitor", (error, origin) => {
    record(origin === "unhandledRejection" ? "monitor-rejection" : "monitor-exception", error);
  });
  return { failures, record };
}
const observer = fault === "shutdown-note-foreign" ? observeRefusal(barrier) : undefined;
const refusal = observer?.failures;
let handled: RuntimeCustodyUncertainError | undefined;
function rethrowLifetimeFailure(error: unknown): never {
  refusal?.set("lifetime", error);
  throw error;
}
const lifetime = await RuntimeLifetimeLock.acquire(0);
const clock = capturedAt === undefined ? systemClock : capturedInstantClock(capturedAt);
try {
  await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }, clock);
  const admission = await acquireDashboardEntrypointAdmission(profileBrowserClosure, workspace, "shared", lifetime);
  installProcessCrashHandlers({ stateRoot: admission.stateRoot, processKind: "dashboard" });
  if (observer) process.prependOnceListener("unhandledRejection", reason => observer.record("rejection-event", reason));
  process.stdout.write(`LIFETIME LOCK ${String(lifetime.port)}\n`);
  const observeStop: NonNullable<NonNullable<Parameters<typeof composeDashboardApplication>[0]["workerProcess"]>["spawn"]> = (request, spawn) => {
    workerSpawns++;
    const port = spawn(request);
    const onWorkerMessage: typeof port.onWorkerMessage = listener => {
      port.onWorkerMessage(message => {
        if (fault === "queue-day-get-overtaken" && typeof message === "object" && message !== null
          && "kind" in message && message.kind === "worker-activity") replayWorkerActivity = () => listener(message);
        listener(message);
      });
    };
    return { ...port, onWorkerMessage, send(message, callback) {
      if (message.kind === "worker-stop") process.stdout.write("Sending worker stop\n");
      port.send(message, error => callback(error ?? (fault === "worker-stop" && message.kind === "worker-stop"
        ? new TypeError("private synthetic shutdown detail") : null)));
    } };
  };
  const spawnUnclaimed = scriptedWorkerSpawner([]);
  const race = shutdownRace
    ? installShutdownNoteRace(admission, lifetime, barrier, { snapshot: shutdownAuthoritySnapshot, observeParent: observeShutdownParentTransactions })
    : undefined;
  await using _race = race === undefined ? undefined : { [Symbol.asyncDispose]: () => {
    if (!refusal) return race.close();
    return race.close().catch((error: unknown) => {
      refusal.set("race", error);
      throw error;
    });
  } };
  await startRebuildRuntime({ isolation: rebuildRuntimeIsolation, args: ["dashboard"],
    dashboard: () => composeDashboardApplication({ admission, isolation: rebuildRuntimeIsolation, repoRoot: workspace, lifetimeLock: lifetime,
      backendPortOverride: 0, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { launch: fixtureWorkerLaunch(lifetime, barrier), spawn: fault === "unclaimed-worker" ? request => {
        const child = spawnUnclaimed(request);
        process.stdout.write("UNCLAIMED FIXTURE WORKER\n");
        return child;
      } : observeStop } }) }).catch((error: unknown) => {
    refusal?.set("runtime", error);
    if ((fault === "stream-close-unproved" || fault === "shutdown-note-foreign") && error instanceof RuntimeCustodyUncertainError) {
      admission.assertLive();
      lifetime.assertHeld();
      process.stdout.write(fault === "shutdown-note-foreign" ? "Witness admission refused with admission and lifetime held\n"
        : "Stream close refused with admission and lifetime held\n");
    }
    const origins = dashboardStopOrigins(error);
    if (origins.length > 0) process.stderr.write(`${JSON.stringify({ dashboardStopOrigins: origins })}\n`);
    throw error;
  });
} catch (error) {
  if (!(error instanceof RuntimeCustodyUncertainError) || error !== refusal?.get("runtime")
    || !dashboardStopOrigins(error).includes("witness-registry-observation-changed")) throw error;
  handled = error;
} finally {
  try { await lifetime.close(); }
  catch (error) { rethrowLifetimeFailure(error); }
}
if (handled !== undefined && observer !== undefined) {
  await new Promise<void>(resolve => setImmediate(resolve));
  observer.record("handled-refusal", handled);
  process.exit(1);
}
