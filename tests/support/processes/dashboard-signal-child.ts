import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync, writeSync } from "node:fs";
import { Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { Worker } from "node:worker_threads";
import { DashboardReadModelError } from "../../../src/backend/storage/sqlite/authority-errors.js";
import { refusalCauseOf } from "../../../src/backend/storage/sqlite/read-model/refusal-cause.js";
import { ReadLaneReadError } from "../../../src/backend/storage/sqlite/dashboard-read-protocol.js";
import { authenticateStoredWriteResolution } from "../../../src/backend/storage/sqlite/authority-run-evidence.js";
import { I9_SEARCH_READ, I9_SEARCH_RESULTS } from "../../../src/models/ui/i9-creation.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { WriteIntentRecordSchema } from "../../../src/rules/write-safety/write-safety.js";
import { DashboardStreamHub } from "../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { dashboardStopCauses, installProcessCrashHandlers } from "../../../src/backend/app/bootstrap/process-crash.js";
import { composeDashboardApplication } from "../../../src/backend/app/composition/dashboard/compose.js";
import { startRebuildRuntime } from "../../../src/backend/app/composition/runtime-composition.js";
import { initializeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeCustodyUncertainError } from "../../../src/backend/storage/maintenance/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { publicWorkflowDescriptor } from "../../../src/backend/app/registries/workflow-descriptors.js";
import { RunRecordService } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { refused } from "../../../src/backend/runs/lifecycle/run-lifecycle-outcome.js";
import { launchRefusal } from "../../../src/backend/runs/start/launch-modes.js";
import { RunQueueProjection } from "../../../src/backend/runs/projections/run-queue-projection.js";
import { profileBrowserClosure } from "../../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireDashboardEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { capturedInstantClock, systemClock } from "../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../fixtures/preflight-seams.js";
import { fixtureWorkerLaunch } from "../helpers/backend/dashboard-child-world.js";
import { scriptedWorkerSpawner } from "../helpers/backend/fake-worker-port.js";
import { isWitnessAdmissionRefusal, recordWitnessStop } from "../helpers/backend/witness-admission-trace.js";

const [workspace, barrier, fault, capturedAt] = process.argv.slice(2);
if (workspace === undefined || barrier === undefined) throw new Error("dashboard-signal-child requires <workspace> <barrier>");
if (fault === "refuse-retry") {
  const upload = publicWorkflowDescriptor("onboarding");
  if (!upload) throw new Error("Missing Onboarding descriptor");
  const message = launchRefusal(upload, false);
  if (!message) throw new Error("Missing Onboarding hold");
  mock.method(RunRecordService.prototype, "retry", () => refused({ reason: "policy-refused", message }));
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

function restoreQueuedAbsence(store: DatabaseSync, writeIntentId: string) {
  const row = store.prepare(`SELECT payload_json FROM write_intents WHERE id=? AND status='parked'
    AND json_extract(payload_json,'$.recheck.commandId') IN
      (SELECT command_id FROM command_audits WHERE json_extract(payload_json,'$.request.type')='resolve-write-absent')`).get(writeIntentId);
  if (row === undefined) return false;
  const intent = WriteIntentRecordSchema.parse(JSON.parse(String(row.payload_json)));
  if (intent.status !== "parked" || !intent.recheck || intent.taskId !== "i9/create-profile") throw new Error("Expected a queued I-9 profile answer");
  const { recheck, parkedCode: _code, message: _message, authorityReason: _reason, ...base } = intent;
  const { commandId, auditId, expectedRunVersion, requestedAt: resolvedAt } = recheck;
  const { generation, idempotencyKeyDigest, bindingProofDigest, runId, runAttempt } = intent;
  const evidence = { idempotencyKeyDigest, source: I9_SEARCH_RESULTS, sourceState: I9_SEARCH_READ, observedAt: resolvedAt,
    queryDigest: sha256Hex(intent.idempotencyKey), evidenceRef: `observation:${commandId}` };
  const retryable = WriteIntentRecordSchema.parse({ ...base, status: "retryable", version: intent.version + 1, resolvedAt, updatedAt: resolvedAt,
    settlement: { state: "operator-confirmed-absent", writeIntentId, generation, operator: "local-operator", confirmedAt: resolvedAt, evidence },
    resolution: { commandId, auditId, expectedRunVersion, writeIntentId, writeAttemptId: intent.currentAttemptId,
      generation, bindingProofDigest, idempotencyKeyDigest, runId, runAttempt, decision: "absent", resolvedAt } });
  authenticateStoredWriteResolution(store, retryable);
  const result = store.prepare("UPDATE write_intents SET status='retryable', payload_json=? WHERE id=? AND status='parked'").run(JSON.stringify(retryable), writeIntentId);
  if (result.changes !== 1) throw new Error("Queued I-9 profile answer changed");
  return true;
}

if (fault === "journey") {
  const detailOf = ReadLaneReadError.causeDetail.bind(ReadLaneReadError);
  mock.method(ReadLaneReadError, "causeDetail", (error: unknown) => {
    const detail = detailOf(error);
    if (detail !== undefined || error instanceof DashboardReadModelError) {
      const journeyReadRefusal = detail ?? refusalCauseOf(error).detail;
      writeSync(2, `${JSON.stringify({ journeyReadRefusal })}\n`);
    }
    return detail;
  });
  const damage = join(barrier, "damage-ending");
  const queuedAbsence = join(barrier, "queued-absence");
  const prepare = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).prepare.value;
  if (prepare === undefined) throw new Error("Missing SQLite prepare");
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
    if (args[0].startsWith("UPDATE database_states SET authority_generation=") && existsSync(queuedAbsence)) {
      if (restoreQueuedAbsence(this, readFileSync(queuedAbsence, "utf8"))) DatabaseSync.prototype.prepare = prepare;
    }
    if (args[0].startsWith("UPDATE database_states SET authority_generation=") && existsSync(damage)) {
      const result = prepare.call(this, `UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck')
        WHERE id=? AND status='parked' AND json_extract(payload_json,'$.recheck.commandId') IN
          (SELECT command_id FROM command_audits WHERE json_extract(payload_json,'$.request.type')='fail-read-back')`).run(readFileSync(damage, "utf8"));
      if (result.changes === 1) DatabaseSync.prototype.prepare = prepare;
    }
    return prepare.apply(this, args);
  };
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
function reportJourneyRejection(label: "journeyDetachedRejection" | "journeyTopLevelRejection" | "journeyStopFailure" | "journeyUncaughtException", error: unknown): void {
  const diagnostic = JSON.stringify({ [label]: dashboardStopCauses(error) });
  try {
    writeSync(2, `${diagnostic}\n`);
  } catch {
    return;
  }
}

const lifetime = await RuntimeLifetimeLock.acquire(0);
const witnessTrace = fault === "witness-admission-cancel" || fault === "witness-admission-silent"
  ? join(barrier, "witness-admission-trace") : undefined;
if (witnessTrace !== undefined) {
  const assertClosed = lifetime.assertOwnedChildClosed.bind(lifetime);
  mock.method(lifetime, "assertOwnedChildClosed", (child: Parameters<typeof assertClosed>[0]) => {
    const witness = child.spawnargs.some(arg => arg.endsWith("/witness-write-worker.ts"));
    try { assertClosed(child); }
    catch (error) {
      if (witness) appendFileSync(witnessTrace, "parent-closure-unproved\n", { mode: 0o600 });
      throw error;
    }
    if (witness) appendFileSync(witnessTrace, "parent-closure-proved\n", { mode: 0o600 });
  });
}
const clock = capturedAt === undefined ? systemClock : capturedInstantClock(capturedAt);
try {
  await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }, clock);
  const admission = await acquireDashboardEntrypointAdmission(profileBrowserClosure, workspace, "shared", lifetime);
  installProcessCrashHandlers({ stateRoot: admission.stateRoot, processKind: "dashboard" });
  if (fault === "journey") {
    process.prependOnceListener("unhandledRejection", (error: unknown) => {
      reportJourneyRejection("journeyDetachedRejection", error);
    });
    process.once("uncaughtExceptionMonitor", (error, origin) => {
      reportJourneyRejection(origin === "unhandledRejection" ? "journeyTopLevelRejection" : "journeyUncaughtException", error);
    });
  }
  process.stdout.write(`LIFETIME LOCK ${String(lifetime.port)}\n`);
  const observeStop: NonNullable<NonNullable<Parameters<typeof composeDashboardApplication>[0]["workerProcess"]>["spawn"]> = (request, spawn) => {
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
  await startRebuildRuntime({ isolation: rebuildRuntimeIsolation, args: ["dashboard"],
    dashboard: async () => {
      const dashboard = await composeDashboardApplication({ admission, isolation: rebuildRuntimeIsolation, repoRoot: workspace, lifetimeLock: lifetime,
        backendPortOverride: 0, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
        workerProcess: { launch: fixtureWorkerLaunch(lifetime, barrier), spawn: fault === "unclaimed-worker" ? request => {
          const child = spawnUnclaimed(request);
          process.stdout.write("UNCLAIMED FIXTURE WORKER\n");
          return child;
        } : observeStop } });
      if (fault !== "journey") return dashboard;
      return { ...dashboard, async stop() {
        try { await dashboard.stop(); }
        catch (error) { reportJourneyRejection("journeyStopFailure", error); throw error; }
      } };
    } }).catch((error: unknown) => {
    if (fault === "witness-admission-silent" && isWitnessAdmissionRefusal(error)) {
      admission.assertLive();
      lifetime.assertHeld();
      recordWitnessStop(barrier);
      process.exitCode = 1;
      return;
    }
    if (fault === "stream-close-unproved" && error instanceof RuntimeCustodyUncertainError) {
      admission.assertLive();
      lifetime.assertHeld();
      process.stdout.write("Stream close refused with admission and lifetime held\n");
    }
    throw error;
  });
} finally { await lifetime.close(); }
if (witnessTrace !== undefined) appendFileSync(witnessTrace, "parent-lifetime-closed\n", { mode: 0o600 });
