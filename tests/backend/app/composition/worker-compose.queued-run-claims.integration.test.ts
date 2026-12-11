import { WorkerLogMessageSchema, type WorkerLogMessage } from "../../../../src/backend/runtime/workers/worker-messages.js";
import type { LogAppendResult } from "../../../../src/backend/storage/events/log-mutations.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { PREFERENCES_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import * as privateFiles from "../../../../src/backend/storage/configuration/credential-safe-file.js";

import * as credentialStores from "../../../../src/backend/storage/configuration/credential-store.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { createWorkerCompositionTestWorld } from "../../../support/helpers/backend/worker-composition-world.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import assert from "node:assert/strict";
import { WorkerSignInHoldError } from "../../../../src/backend/runtime/workers/worker-sign-in-hold.js";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import { composeWorkerRuntime, parseWorkerArguments } from "../../../../src/backend/app/composition/worker-compose.js";
import { PreflightObservationChangedError } from "../../../../src/rules/preflight/preflight-admission.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";

import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { type GateSourcePort } from "../../../../src/backend/runtime/gates/gate-source-runtime.js";

import { AppSettingsSchema } from "../../../../src/models/config/app-settings.js";
import { SETTINGS_SCHEMA_HASH, derivePersistedSettingsFingerprint, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { SETTINGS_RUNTIME_IDENTITY_CORRUPTIONS, persistCorruptJournaledSettings } from "../../../support/fixtures/integration/settings-runtime-corruption-fixtures.js";
import { RUN_ID, WORKFLOW_ID, sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { settingsSetOperations } from "../../../support/fixtures/settings-operation-fixtures.js";
import { AuthorityDatabase, createCredentialStore, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { happySessionHarness, personLookupQueuedRun, type SessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const {NOW, POOL_INDEX_1, repoRootWithState, seedQueuedRun, reopen, captureSyntheticClosure, resolvedSettings, profileAdmission, stateRootFor, concurrentWorkers, databaseDescriptors, composeInput, cleanup } = createWorkerCompositionTestWorld();


afterEach(cleanup);
const POOL_INDEX_2 = PositiveIntSchema.parse(2);

it("returns a typed changed-observation report at boot with no browser or claim effects", async () => {
  const { repoRoot, stateRoot } = await repoRootWithState(); const clock = manualClock(new Date(NOW));
  seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
  const sessions = happySessionHarness(); let observations = 0;
  const input = composeInput({ repoRoot, clock, sessions, poolIndex: POOL_INDEX_1 });
  const report = await composeWorkerRuntime({ ...input,
    preflightRunnerFactory: selected => healthyRuntimePreflightRunners(selected).map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run() { observations++; throw new PreflightObservationChangedError(); },
    }) });
  assert.equal(report.stopped, "preflight-refused"); assert.equal(report.closure, "proved"); assert.deepEqual(report.outcomes, []);
  assert.equal(observations, 1); assert.equal(sessions.opens("ucpath"), 0); assert.equal(sessions.opens("crm"), 0);
  const database = reopen(stateRoot, clock);
  assert.equal(database.authority.runs.get(RUN_ID)?.lifecycle.state, "queued");
});

it("returns a blocked preflight refusal at drain boot without claiming or opening browsers", async () => {
  const { repoRoot, stateRoot } = await repoRootWithState(); const clock = manualClock(new Date(NOW));
  seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
  const sessions = happySessionHarness();
  const input = composeInput({ repoRoot, clock, sessions, poolIndex: POOL_INDEX_1 });
  const report = await composeWorkerRuntime({ ...input,
    preflightRunnerFactory: selected => healthyRuntimePreflightRunners(selected).map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run() { return { check: runner.check, state: "unhealthy" as const, summary: "Fixture blocked", impact: "Claim blocked" }; },
    }) });
  assert.equal(report.stopped, "preflight-refused");
  assert.equal(report.preflightRefusal?.code, "PREFLIGHT_BLOCKED");
  assert.equal(report.preflightRefusal?.reason, "blocked"); assert.equal(report.closure, "proved");
  assert.equal(sessions.opens("ucpath"), 0); assert.equal(sessions.opens("crm"), 0);
  assert.equal(reopen(stateRoot, clock).authority.runs.get(RUN_ID)?.lifecycle.state, "queued");
});

function persistUnjournaledWorkerSettings(repoRoot: string, clock: TestClock, patch: unknown) {
  patch = settingsSetOperations(patch);
  const patchFingerprint = deriveSettingsPatchFingerprint(patch);
  const command = {
    commandId: "33333333-3333-4333-8333-333333333333",
    requestedAt: "2026-08-28T12:00:00.000Z",
    requestedBy: "local-operator",
    source: "dashboard",
    family: "settings",
    type: "apply-settings",
    target: { expectedRevision: 1 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint, patch },
  };
  const baseline = reopen(stateRootFor(repoRoot), clock);
  try { command.target.expectedRevision = readSettings(baseline.authority).revision; } finally { baseline.close(); }
  return Object.freeze({ command, settingsFingerprint: derivePersistedSettingsFingerprint({ browser: { headless: false } }) });
}

function persistJournaledWorkerSettings(
  repoRoot: string,
  stateRoot: string,
  clock: TestClock,
  patch: unknown,
): void {
  const persisted = persistUnjournaledWorkerSettings(repoRoot, clock, patch);
  const database = AuthorityDatabase.open(
    { path: join(stateRoot, "state.db"), busyTimeoutMs: 250, migrationOwner: "unit-test" },
    clock,
  );
  try {
    journalWorkerSettings(database, persisted, stateRoot);
    const record = readSettings(database.authority);
    const resolved = resolveConfigWithProvenance(record.settings, hostConfigFacts({}), clock, { stateRoot, artifactRoot: join(stateRoot, "artifacts") });
    database.withAuthorityTransaction((repositories) => {
      const configSnapshotId = "55555555-5555-4555-8555-555555555555";
      repositories.configSnapshots.insert({ ...PREFERENCES_SNAPSHOT,
        configSnapshotId,
        revision: record.revision,
        fingerprint: resolved.fingerprint,
        capturedAt: clock.now().toISOString(),
        capturedBy: "local-operator",
        config: resolved.config,
        provenance: resolved.provenance,
      });
      repositories.runtimeConfig.activate({
        settingsRevision: record.revision,
        settingsFingerprint: record.settingsFingerprint,
        configSnapshotId,
        configFingerprint: resolved.fingerprint,
        activatedAt: clock.now().toISOString(),
      });
    });
  } finally {
    database.close();
  }
}

function journalWorkerSettings(
  database: AuthorityDatabase,
  persisted: ReturnType<typeof persistUnjournaledWorkerSettings>,
  stateRoot: string,
): void {
  const clock = manualClock(new Date(NOW));
  if (database.authority.runtimeConfig.get() === undefined) {
    const resolved = resolveConfigWithProvenance(readSettings(database.authority).settings, hostConfigFacts({}), clock, {
      stateRoot, artifactRoot: join(stateRoot, "artifacts"),
    });
    database.authority.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: randomUUID(), revision: readSettings(database.authority).revision,
      fingerprint: resolved.fingerprint, capturedAt: clock.now().toISOString(),
      capturedBy: "local-operator", config: resolved.config, provenance: resolved.provenance });
  }
  const result = executeSettingsCommand({ authority: database, clock, ids: sequentialIdFactory("4"),
    settings: createSettingsApplicationExecutor((value) => resolveConfigWithProvenance(value, hostConfigFacts({}), clock, { stateRoot, artifactRoot: join(stateRoot, "artifacts") }), createCredentialStore({ stateRoot })) }, persisted.command);
  assert.equal(result.state, "applied");
}

function assertStoppedWorkerLifetimes(repoRoot: string, clock: TestClock): void {
  const database = reopen(stateRootFor(repoRoot), clock);
  for (const slot of database.authority.workerSlots.list()) {
    assert.equal(database.authority.runs.listByWorker(slot.workerId).some(run => ["claimed", "validating", "running"].includes(run.lifecycle.state)), false);
  }
}

function fixtureWorkerIpc(result: (request: WorkerLogMessage) => LogAppendResult = () => "inserted") {
  const ipc = { send: Object.getOwnPropertyDescriptor(process, "send"), connected: Object.getOwnPropertyDescriptor(process, "connected"),
    disconnect: Object.getOwnPropertyDescriptor(process, "disconnect"), on: Object.getOwnPropertyDescriptor(process, "on"),
    off: Object.getOwnPropertyDescriptor(process, "off") };
  const fixture = new EventEmitter();
  const originalSend = process.send?.bind(process), on = process.on.bind(process), off = process.off.bind(process);
  for (const [method, original] of [["on", on], ["off", off]] as const) {
    Object.defineProperty(process, method, { configurable: true, value: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "message") fixture[method](event, listener); else original(event, listener);
      return process;
    } });
  }
  const deliver = (message: unknown) => queueMicrotask(() => fixture.emit("message", message, undefined));
  Object.defineProperty(process, "send", { configurable: true, writable: true,
    value: (message: unknown, ...rest: unknown[]) => {
      if (!(typeof message === "object" && message !== null && "kind" in message && typeof message.kind === "string" && message.kind.startsWith("worker-"))) {
        return originalSend !== undefined && Boolean(Reflect.apply(originalSend, process, [message, ...rest]));
      }
      const callback = rest.at(-1);
      if (typeof callback === "function") Reflect.apply(callback, undefined, [null]);
      const log = WorkerLogMessageSchema.safeParse(message).data;
      if (log?.kind === "worker-log-append") {
        const outcome = result(log);
        deliver({ kind: "worker-log-ack", throughSeq: log.seq,
          rows: [{ sequence: log.seq, eventId: log.record.eventId, result: outcome }] });
      } else if (log?.kind === "worker-log-flush") {
        result(log);
        deliver({ kind: "worker-log-flushed", requestId: log.requestId, throughSeq: log.throughSeq });
      } else if (message.kind === "worker-ready") {
        deliver({ kind: "worker-log-enabled" });
      }
      return true;
    } });
  Object.defineProperty(process, "connected", { configurable: true, get: () => true });
  Object.defineProperty(process, "disconnect", { configurable: true, writable: true, value: () => undefined });
  return {
    listeners: () => fixture.listenerCount("message"),
    close() {
      for (const [key, descriptor] of Object.entries(ipc)) {
        if (descriptor === undefined) Reflect.deleteProperty(process, key); else Object.defineProperty(process, key, descriptor);
      }
    },
  };
}

describe("worker CLI argument parsing", () => {
  it("accepts an explicit positive pool index", () => {
    assert.deepEqual(parseWorkerArguments([WORKFLOW_ID, "--pool-index", "2", "--drain"]), {
      workflowId: WORKFLOW_ID,
      poolIndex: POOL_INDEX_2,
      drain: true,
    });
  });

  it("refuses absent, malformed, zero, and duplicate pool-index flags", () => {
    assert.throws(() => parseWorkerArguments([WORKFLOW_ID]), /requires --pool-index/);
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", "many"]),
      /must be a positive integer; received many/,
    );
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", "0"]),
      /must be a positive integer; received 0/,
    );
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", "1", "--pool-index", "2"]),
      /duplicate worker flag: --pool-index/,
    );
    const oversized = "999999999999999999999999999999";
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", oversized]),
      new RegExp(`--pool-index.*${oversized}`, "u"),
    );
  });

  it("refuses missing values, duplicate drain flags, and unknown flags by name", () => {
    assert.throws(() => parseWorkerArguments([]), /needs a workflow id/);
    assert.throws(() => parseWorkerArguments(["not-registered", "--pool-index", "1"]), /is not registered/);
    assert.throws(
      () => parseWorkerArguments(["separations-kuali-finalization", "--pool-index", "1", "--drain"]),
      /is not registered/,
    );
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", "--drain"]),
      /requires a positive integer value/,
    );
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", "1", "--drain", "--drain"]),
      /duplicate worker flag: --drain/,
    );
    assert.throws(
      () => parseWorkerArguments([WORKFLOW_ID, "--pool-index", "1", "--headed"]),
      /unknown worker flag: --headed/,
    );
  });
});

describe("composed worker runtime", () => {
  it("three workers boot, poll and claim without creating file authority", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    const reports = await concurrentWorkers(repoRoot, clock);
    assert.deepEqual(reports.flatMap(({ outcomes }) => outcomes), ["done"],
      "one queued run completes while the other workers observe idle");
    assert.deepEqual(reports.flatMap(({ loadedParsers }) => loadedParsers), [],
      "Person Lookup starts, polls, and executes without loading OCR or spreadsheet parsers");
    assert.equal(existsSync(join(stateRoot, "settings")), false, "boot and polling create no file authority or lock");
  });

  it("flushes and claims another queued item in the same worker after an optional diagnostic hits the budget", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    persistJournaledWorkerSettings(repoRoot, stateRoot, clock, { daemon: { idleRepollMs: 10 } });
    const database = reopen(stateRoot, clock);
    const stop = new AbortController();
    const refusal = Promise.withResolvers<void>();
    let flushesAfterRefusal = 0, budgetRefused = false;
    const ipc = fixtureWorkerIpc(log => {
      if (log.kind === "worker-log-flush" && budgetRefused) flushesAfterRefusal++;
      if (log.kind === "worker-log-append" && log.record.payload.kind === "debug" && log.record.payload.event.code === "synthetic-budget-refusal") {
        budgetRefused = true;
        refusal.resolve();
        return "budget-full";
      }
      return "inserted";
    });
    const secondId = randomUUID();
    const idleAfterFirst = Promise.withResolvers<void>(), idleAfterSecond = Promise.withResolvers<void>();
    const input = composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1, stopSignal: stop.signal });
    const slot = database.authority.workerSlots.active(WORKFLOW_ID)[0];
    const profile = input.admission.readProfileRegistry();
    assert.ok(slot && profile.activeProfileId);
    let reportSlowOperation: Parameters<typeof input.openDatabase>[2];
    const running = composeWorkerRuntime({
      ...input,
      args: [WORKFLOW_ID, "--pool-index", "1", "--worker-id", slot.workerId, "--ordinal", String(slot.ordinal),
        "--launch-command-id", randomUUID(), "--profile-id", profile.activeProfileId, "--session-generation", String(profile.sessionGeneration)],
      openDatabase: (options, openClock, slowOperation) => {
        reportSlowOperation = slowOperation;
        return input.openDatabase(options, openClock, slowOperation);
      },
      heartbeatIntervalMs: 10,
      afterClaimAdmissionCheck: () => {
        const member = database.authority.workerSlots.active(WORKFLOW_ID)[0];
        if (member === undefined || database.authority.runs.listByWorker(member.workerId).some(run => runClaim(run) !== undefined)) return;
        if (database.authority.runs.get(RUN_ID)?.lifecycle.state === "terminal") idleAfterFirst.resolve();
        if (database.authority.runs.get(secondId)?.lifecycle.state === "terminal") idleAfterSecond.resolve();
      },
    });
    try {
      await Promise.race([idleAfterFirst.promise, running]);
      const member = database.authority.workerSlots.list(WORKFLOW_ID)[0]; assert.ok(member);
      const pool = database.authority.workerPools.get(WORKFLOW_ID); assert.ok(pool);
      const first = database.authority.runs.get(RUN_ID); assert.ok(first?.lifecycle.state === "terminal");
      assert.equal(first.lifecycle.outcome, "done"); assert.equal(member.retiredAt, null);
      assert.equal(member.paused, false);
      assert.ok(reportSlowOperation);
      reportSlowOperation({ name: "synthetic-budget-refusal", durationMs: 100 });
      await Promise.race([refusal.promise, running]);
      seedQueuedRun(stateRoot, clock, personLookupQueuedRun({ runId: secondId, itemId: randomUUID() }));
      await Promise.race([idleAfterSecond.promise, running]);
      const second = database.authority.runs.get(secondId); assert.ok(second?.lifecycle.state === "terminal");
      assert.equal(second.lifecycle.outcome, "done");
      assert.deepEqual(database.authority.workerPools.get(WORKFLOW_ID), pool);
      assert.deepEqual(database.authority.workerSlots.get(member.workerId), member);
      assert.equal(second.lifecycle.state === "terminal" && second.claimGeneration, 1);
      assert.ok(flushesAfterRefusal > 0);
    } finally { stop.abort(); try { await running; } finally { ipc.close(); } }
  });

  it("boots a paused member that claims nothing, then claims on its idle repoll once the slot is resumed without any message", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    persistJournaledWorkerSettings(repoRoot, stateRoot, clock, { daemon: { idleRepollMs: 10 } });
    const stop = new AbortController();
    const input = composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1,
      args: [WORKFLOW_ID, "--pool-index", "1"], stopSignal: stop.signal });
    const database = reopen(stateRoot, clock);
    const member = database.authority.workerSlots.active(WORKFLOW_ID)[0]; assert.ok(member);
    database.authority.workerSlots.setPaused({ workerId: member.workerId, paused: true, now: NOW });
    let claimAdmissions = 0;
    const running = composeWorkerRuntime({
      ...input,
      heartbeatIntervalMs: 10,
      afterClaimAdmissionCheck: () => { claimAdmissions += 1; },
    });
    let failure: unknown;
    void running.catch((error: unknown) => { failure = error; });
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(failure, undefined);
      assert.equal(claimAdmissions, 0);
      assert.equal(database.authority.runs.get(RUN_ID)?.lifecycle.state, "queued");
      database.authority.workerSlots.setPaused({ workerId: member.workerId, paused: false, now: NOW });
      await vi.waitFor(() => {
        assert.equal(failure, undefined);
        const run = database.authority.runs.get(RUN_ID);
        assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
      }, { timeout: 5_000, interval: 10 });
      assert.equal(claimAdmissions >= 1, true);
    } finally { stop.abort(); await running; }
  });

  it("starts and awaits shutdown of registered gate source ports", async () => {
    const { repoRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    let subscribed = 0;
    let stopped = 0;
    const port: GateSourcePort = {
      kind: "external",
      sourceId: "composition-startup-fixture",
      bindCorrelation: () => "synthetic-correlation",
      subscribe: async (_deliver, _signal) => {
        subscribed += 1;
        return async () => { stopped += 1; };
      },
    };
    const report = await composeWorkerRuntime({
      ...composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1 }),
      gateSourcePorts: [port],
    });
    assert.equal(report.stopped, "idle");
    assert.equal(subscribed, 1, "composeWorkerRuntime must start its registered gate source runtime");
    assert.equal(stopped, 1, "composeWorkerRuntime must await source shutdown before returning");
  });

  it("reports a gate source stop failure together with the worker failure", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    const primary = new Error("claim admission refused"), stopFailure = new Error("gate source stop refused");
    const port: GateSourcePort = {
      kind: "external",
      sourceId: "composition-stop-failure-fixture",
      bindCorrelation: () => "synthetic-correlation",
      subscribe: () => Promise.resolve(() => Promise.reject(stopFailure)),
    };
    const reported = await composeWorkerRuntime({
      ...composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1 }),
      gateSourcePorts: [port],
      afterClaimAdmissionCheck: () => { throw primary; },
    }).then(() => assert.fail("the worker must report its failures"), (error: unknown) => error);
    const seen = new Set<unknown>(), pending = [reported];
    while (pending.length > 0) {
      const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
      if (value instanceof AggregateError) pending.push(...(value.errors as unknown[]));
      if (value instanceof Error) pending.push(value.cause);
    }
    assert.ok(seen.has(primary), "the worker failure must survive the gate source stop failure");
    assert.ok(seen.has(stopFailure), "the gate source stop failure must be reported");
  });

  it("disposes the worker IPC routing listener after a rejected gate source stop, reporting both failures", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    const primary = new Error("claim admission refused"), stopFailure = new Error("gate source stop refused");
    const port: GateSourcePort = {
      kind: "external",
      sourceId: "composition-router-stop-fixture",
      bindCorrelation: () => "synthetic-correlation",
      subscribe: () => Promise.resolve(() => Promise.reject(stopFailure)),
    };
    const input = composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1 });
    const registry = input.admission.readProfileRegistry();
    const slots = reopen(stateRoot, clock);
    const slot = slots.withAuthorityTransaction(repositories => repositories.workerSlots.active(WORKFLOW_ID).find(entry => entry.poolIndex === POOL_INDEX_1));
    slots.close();
    assert.ok(slot && registry.activeProfileId);
    const listening = process.listeners("message");
    let routed = false, reported: unknown;
    const ipc = fixtureWorkerIpc();
    try {
      reported = await composeWorkerRuntime({
        ...input,
        args: [WORKFLOW_ID, "--pool-index", String(POOL_INDEX_1), "--drain", "--worker-id", slot.workerId, "--ordinal", String(slot.ordinal),
          "--launch-command-id", randomUUID(), "--profile-id", registry.activeProfileId, "--session-generation", String(registry.sessionGeneration)],
        gateSourcePorts: [port],
        afterClaimAdmissionCheck: () => { routed = ipc.listeners() === 1; throw primary; },
      }).then(() => assert.fail("the worker must report its failures"), (error: unknown) => error);
    } finally { ipc.close(); }
    assert.equal(routed, true, "the inherited launch must route worker IPC while the worker runs");
    assert.equal(ipc.listeners(), 0, "the fixture worker IPC listener must be disposed");
    assert.deepEqual(process.listeners("message"), listening, "the IPC routing listener must be disposed");
    const seen = new Set<unknown>(), pending = [reported];
    while (pending.length > 0) {
      const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
      if (value instanceof AggregateError) pending.push(...(value.errors as unknown[]));
      if (value instanceof Error) pending.push(value.cause);
    }
    assert.ok(seen.has(primary), "the worker failure must survive the gate source stop failure");
    assert.ok(seen.has(stopFailure), "the gate source stop failure must be reported");
  });

  it("ignores retired unjournaled file bytes and claims using SQLite settings", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    const directory = join(stateRoot, "settings"); mkdirSync(directory);
    const path = join(directory, "settings.json"); writeFileSync(path, "retired invalid authority");
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    const report = await composeWorkerRuntime(composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1 }));
    assert.deepEqual(report.outcomes.map(({ state }) => state), ["done"]);
    assert.equal(readFileSync(path, "utf8"), "retired invalid authority");
    assertStoppedWorkerLifetimes(repoRoot, clock);
  });

  it.each(SETTINGS_RUNTIME_IDENTITY_CORRUPTIONS)(
    "refuses valid settings bytes with corrupt $label on worker boot",
    async (corruption) => {
      const { repoRoot, stateRoot } = await repoRootWithState();
      const clock = manualClock(new Date(NOW));
      seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
      const sessions = happySessionHarness();
      const input = composeInput({ repoRoot, clock, sessions, poolIndex: POOL_INDEX_1 });
      const fixture = persistCorruptJournaledSettings({
        repoRoot,
        stateRoot,
        clock,
        corruption,
        activateRuntime: true,
        admission: profileAdmission(repoRoot), credentials: boundProfileCredentials(profileAdmission(repoRoot)),
      });
      const before = readFileSync(join(stateRoot, "state.db"));
      const readPrivateFile = privateFiles.readPrivateFile;
      const credentialReads: string[] = [];
      const readSpy = vi.spyOn(privateFiles, "readPrivateFile").mockImplementation((path, options) => {
        if (path === join(stateRoot, "credentials", "protected.json")) credentialReads.push(path);
        return readPrivateFile(path, options);
      });
      try {
        await assert.rejects(
          composeWorkerRuntime(input),
          corruption.id === "command-envelope" ? /command-row-identity-mismatch/u : /command-audit-settlement-mismatch/u,
        );
      } finally { readSpy.mockRestore(); }
      const raw = new DatabaseSync(join(stateRoot, "state.db"), { readOnly: true });
      try {
        const row = raw.prepare("SELECT payload_json FROM settings WHERE id='current'").get();
        assert.equal(typeof row?.payload_json, "string");
        assert.deepEqual(AppSettingsSchema.parse(JSON.parse(String(row?.payload_json))).saved, fixture.record);
        assert.equal(raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN_ID)?.state, "queued");
        assert.deepEqual(raw.prepare("SELECT id FROM worker_slots WHERE retired_at IS NULL").all().map(row => row.id), ["person-lookup-worker-1"]);
      } finally { raw.close(); }
      assert.deepEqual(readFileSync(join(stateRoot, "state.db")), before);
      assert.deepEqual(credentialReads, [], "native corruption refuses before credential values are read");
      assert.equal(sessions.opens("ucpath"), 0);
      assert.equal(sessions.opens("crm"), 0);
    },
  );

  it("uses persisted settings after restart for the worker session-acquisition bound", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    persistJournaledWorkerSettings(
      repoRoot,
      stateRoot,
      clock,
      { timeouts: { sessionAcquireMs: 1 } },
    );
    seedQueuedRun(
      stateRoot,
      clock,
      personLookupQueuedRun(),
      resolvedSettings(stateRoot, clock),
    );
    const unusedResources = happySessionHarness();
    let acquisitionStarts = 0, acquisitionAborts = 0;
    const neverOpeningSessions: SessionFactoryHarness = {
      ...unusedResources,
      factory: { probeProfile: async () => undefined,
        open: input => new Promise<never>((_resolve, reject) => {
          acquisitionStarts++;
          const abort = () => {
            const reason: unknown = input.signal.reason;
            assert.ok(reason instanceof Error, "actual acquisition cancellation must carry its Error");
            acquisitionAborts++; reject(reason);
          };
          if (input.signal.aborted) abort();
          else input.signal.addEventListener("abort", abort, { once: true });
        }),
      },
    };
    const stop = new AbortController();
    const stopFallback = setTimeout(() => {
      stop.abort(new Error("persisted worker config was ignored"));
    }, 5_000);

    try {
      await assert.rejects(composeWorkerRuntime(composeInput({
        repoRoot,
        clock,
        sessions: neverOpeningSessions,
        poolIndex: POOL_INDEX_1,
        stopSignal: stop.signal,
      })), error => error instanceof WorkerSignInHoldError && error.code === "BROWSER_SESSION_ACQUISITION_TIMEOUT" && error.runId === RUN_ID);
      const failed = reopen(stateRoot, clock).authority.runs.get(RUN_ID);
      assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
      const failure = reopen(stateRoot, clock).authority.failures.get(failed.lifecycle.failureId ?? "");
      assert.match(failure?.summary ?? "", /exceeded its 1ms timeouts\.sessionAcquireMs bound/u);
      assert.equal(acquisitionStarts, 1);
      assert.equal(acquisitionAborts, 1);
      assert.equal(unusedResources.opens(), 0);
    } finally {
      clearTimeout(stopFallback);
    }
  });

  it("executes a retained queued run after settings change", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    const original = reopen(stateRoot, clock).authority.runs.get(RUN_ID); assert.ok(original);
    persistJournaledWorkerSettings(
      repoRoot,
      stateRoot,
      clock,
      { browser: { headless: false } },
    );

    const sessions = happySessionHarness();
    const report = await composeWorkerRuntime(composeInput({ repoRoot, clock, sessions, poolIndex: POOL_INDEX_1 }));
    assert.deepEqual(report.outcomes.map(({ state }) => state), ["done"]);
    assert.ok(sessions.opens("ucpath") > 0);
    assert.equal(reopen(stateRoot, clock).authority.runs.get(RUN_ID)?.envelope.configFingerprint,
      original.envelope.configFingerprint);
  });

  it("rolls back a nested settings save when ownership fails at claim admission before either browser opens", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    seedQueuedRun(stateRoot, clock, personLookupQueuedRun());
    const sessions = happySessionHarness();
    let admissionCrossed = false;
    let admissionSettingsRecord: ReturnType<typeof readSettings> | undefined;
    let admissionCurrentRecord: ReturnType<AuthorityDatabase["authority"]["settingsCurrent"]["get"]>;
    let admissionDatabase: AuthorityDatabase | undefined;

    const input = composeInput({ repoRoot, clock, sessions, poolIndex: POOL_INDEX_1 });
    const openDatabase = input.openDatabase;
    assert.ok(openDatabase);
    const refusal = await composeWorkerRuntime({
        ...input,
        openDatabase: (options, openClock, slowOperation) => {
          const database = openDatabase(options, openClock, slowOperation);
          admissionDatabase = database;
          return database;
        },
        afterClaimAdmissionCheck: () => {
          assert.ok(admissionDatabase !== undefined, "claim admission ran before authority opened");
          const persisted = persistUnjournaledWorkerSettings(
            repoRoot,
            clock,
            { browser: { headless: false } },
          );
          admissionSettingsRecord = readSettings(admissionDatabase.authority);
          admissionCurrentRecord = admissionDatabase.authority.settingsCurrent.get();
          journalWorkerSettings(admissionDatabase, persisted, stateRoot);
          admissionCrossed = true;
          throw new Error("synthetic stale owner at claim admission");
        },
      }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.equal(admissionCrossed, true, JSON.stringify({
      errorClass: refusal instanceof Error && ["Error", "TypeError", "RangeError", "RuntimeCustodyUncertainError"].includes(refusal.name) ? refusal.name : "unclassified",
      messageSha256: createHash("sha256").update(refusal instanceof Error ? refusal.message : typeof refusal).digest("hex"),
    }));
    assert.deepEqual(readSettings(reopen(stateRoot, clock).authority), admissionSettingsRecord);
    const database = reopen(stateRoot, clock);
    assert.equal(sessions.opens("ucpath"), 0);
    assert.equal(sessions.opens("crm"), 0);
    assert.match(
      refusal instanceof Error ? refusal.message : String(refusal),
      /synthetic stale owner at claim admission/u,
    );
    assert.equal(database.authority.runs.get(RUN_ID)?.lifecycle.state, "queued");
    assert.equal(database.authority.commands.get("33333333-3333-4333-8333-333333333333"), undefined);
    assert.deepEqual(database.authority.settingsCurrent.get(), admissionCurrentRecord);
  });

  it("releases worker admission when authority open fails without masking that error", async () => {
    const { repoRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    const openFailure = new Error("injected authority open failure");
    await assert.rejects(
      composeWorkerRuntime({
        ...composeInput({
          repoRoot,
          clock,
          sessions: happySessionHarness(),
          poolIndex: POOL_INDEX_1,

        }),
        openDatabase: () => {
          throw openFailure;
        },
      }),
      (error: unknown) => error === openFailure,
    );
    const database = reopen(stateRootFor(repoRoot), clock);
    assert.deepEqual(database.authority.workerSlots.list().map(slot => [slot.workerId, slot.retiredAt]), [["person-lookup-worker-1", null]]);
  });

  it("retains controller and database custody when database closure cannot be proven", async () => {
    const { repoRoot, stateRoot } = await repoRootWithState();
    const clock = manualClock(new Date(NOW));
    const closeFailure = new Error("injected database close failure");
    let stillOpen: AuthorityDatabase | undefined;
    const input = composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: POOL_INDEX_1 });
    const captured = captureSyntheticClosure(repoRoot, clock, credentialStores.createCredentialStore);
    const storeSpy = vi.spyOn(credentialStores, "createCredentialStore").mockImplementation(options => captured.createStore(options));
    try {
      await assert.rejects(composeWorkerRuntime({ ...input, openDatabase: (options, openClock) => captured.openDatabase(options, openClock),
        closeDatabase: database => { stillOpen = database; throw closeFailure; } }), error => {
        assert.ok(error instanceof RuntimeCustodyUncertainError);
        const contains = (value: unknown): boolean => value === closeFailure
          || value instanceof AggregateError && value.errors.some(member => contains(member));
        assert.equal(contains(error), true);
        return true;
      });
      assert.ok(stillOpen);
      const retainedDatabase = stillOpen;
      assert.doesNotThrow(() => retainedDatabase.getMeta(), "the injected close failure left the handle usable");
      assert.equal(databaseDescriptors(stateRoot).length > 0, true);
      input.lifetimeLock.assertHeld();
      assert.ok(captured.report);
      assert.deepEqual(captured.report.outcomes, []);
      captured.assertHeld();
      await captured.closeAfterSyntheticFailure([]);
    } finally { captured.restore(); storeSpy.mockRestore(); }
  });
});
