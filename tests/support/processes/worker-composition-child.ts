import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { acquireSharedRuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { captureSelectedProfileStorage } from "../../../src/backend/profiles/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { receiveRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { readSettings } from "../../../src/backend/runtime/settings/settings-runtime.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../fixtures/preflight-seams.js";
import { happySessionHarness, ManualScheduler } from "../helpers/phase1f-executor-harness.js";
import { duoCeremonyGatesOver } from "../helpers/duo-ceremony-fixtures.js";

const loadedParsers = new Set<string>();
const moduleObserver = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    const name = /\/node_modules\/(pdf-to-img|read-excel-file|write-excel-file|jszip|saxes)\//u.exec(url)?.[1];
    if (name !== undefined) loadedParsers.add(name);
    return loaded;
  },
});

const root = z.string().min(1).parse(process.argv[2]), poolIndex = z.coerce.number().int().min(1).max(3).parse(process.argv[3]);
const clock = manualClock(new Date(z.string().datetime().parse(process.argv[4])));
const controller = new AbortController();
const lifetimeLock = await receiveRuntimeLifetimeLock(z.coerce.number().int().positive().parse(process.argv[5]), () => controller.abort(new Error("fixture-parent-disconnected")));
const machine = acquireSharedRuntimeAdmission(root, lifetimeLock);
let child: ReturnType<typeof machine.profiles.admitProfile> | undefined, database: AuthorityDatabase | undefined;
let entered = false, proved = false;
let lastStartedCheck: string | undefined;
try {
  const selected = captureSelectedProfileStorage(machine);
  child = machine.profiles.admitProfile(selected.profileId);
  const credentials = createCredentialStore({ admission: child, stateRoot: child.stateRoot,
    });
  database = AuthorityDatabase.open(child, { path: selected.authorityPath, busyTimeoutMs: 5000, migrationOwner: "worker-composition-child" },
    clock, undefined, undefined, undefined, credentials);
  const active = database.authority.runtimeConfig.get(); assert.ok(active);
  const settingsRevision = readSettings(database.authority).revision, identity = statSync(selected.authorityPath);
  const run = once(process, "message");
  process.send?.({ state: "ready", detail: JSON.stringify({ pid: process.pid }) });
  assert.equal((await run)[0], "run");
  const { composeWorkerRuntime } = await import("../../../src/backend/app/composition/worker-compose.js");
  entered = true;
  const slot = database.authority.workerSlots.active("person-lookup").find(candidate => candidate.poolIndex === poolIndex);
  assert.ok(slot);
  const report = await composeWorkerRuntime({ lifetimeLock, stopSignal: controller.signal, admission: machine, repoRoot: root, isolation: rebuildRuntimeIsolation, env: {}, clock,
    args: ["person-lookup", "--pool-index", String(poolIndex), "--drain", "--worker-id", slot.workerId, "--ordinal", String(slot.ordinal),
      "--launch-command-id", randomUUID(), "--profile-id", selected.profileId, "--session-generation", String(machine.readProfileRegistry().sessionGeneration)], ids: { uuid: randomUUID },
    preflightRunnerFactory: input => healthyRuntimePreflightRunners(input).map(runner => ({
      ...runner,
      run(context) {
        lastStartedCheck = runner.check;
        return runner.run(context);
      },
    })), sessionFactory: happySessionHarness().factory,
    duoCeremony: duoCeremonyGatesOver(database, clock, new ManualScheduler(clock)),
    heartbeatIntervalMs: 600_000,
    write: () => undefined });
  assert.equal(report.closure, "proved");
  const databaseIdentity = database.backup.getSourceDatabaseIdentity();
  database.close(); database = undefined;
  child.release(); child = undefined;
  machine.release(); proved = true;
  const descriptors = spawnSync("lsof", ["-nP", "-a", "-p", String(process.pid), "-Fn"], { encoding: "utf8" });
  assert.equal(descriptors.status, 0);
  assert.equal(descriptors.stderr, "");
  assert.equal(descriptors.stdout.split("\n").some(line => [selected.authorityPath, selected.authorityPath + "-wal", selected.authorityPath + "-shm"].some(path => line === "n" + path)), false);
  const refusal = report.preflightRefusal;
  process.send?.({ state: "report", detail: JSON.stringify({ pid: process.pid, profileId: selected.profileId,
    databaseIdentity, device: identity.dev, inode: identity.ino,
    configFingerprint: active.configFingerprint, settingsRevision, workerId: report.workerId,
    outcomes: report.outcomes.map(value => value.state), closure: report.closure, stopped: report.stopped,
    loadedParsers: [...loadedParsers].sort(),
    preflightFailure: refusal === undefined ? undefined : {
      phase: refusal.runId === undefined ? "boot" : "claim", code: refusal.code,
      lastStartedCheck, hasObservationSummary: refusal.summary !== undefined,
    } }) });
} catch (error) {
  const failureHash = createHash("sha256").update(error instanceof Error ? `${error.name}:${error.message}` : typeof error).digest("hex");
  process.send?.({ state: "failed", detail: JSON.stringify({ code: "worker-composition-child-failed", failureHash }) });
  process.exitCode = 1;
} finally {
  moduleObserver.deregister();
  if (!entered) { database?.close(); child?.release(); machine.release(); }
  if (proved || process.exitCode === 1) { process.once("disconnect", () => process.exit()); process.disconnect?.(); }
}
