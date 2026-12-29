import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { composeApplicationStop, composeDashboardShutdown } from "../../../../../src/backend/app/composition/dashboard/shutdown-custody.js";
import type { DashboardComposeInput, DashboardRuntime } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { DashboardShutdownCompletedWithErrors } from "../../../../../src/backend/app/composition/runtime-composition.js";
import { WorkerPoolError } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { RuntimeCustodyUncertainError } from "../../../../../src/backend/storage/maintenance/startup-person-stores.js";
import type { RuntimeAdmission } from "../../../../../src/backend/storage/admission/admission.js";
import type { DashboardHttpListener } from "../../../../../src/backend/transports/http/http-server.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import { dashboardStopOrigins, isShutdownRefusal } from "../../../../support/helpers/backend/dashboard-stop-origins.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";

const { events, note } = vi.hoisted(() => ({ events: [] as string[], note: { failure: undefined as Error | undefined } }));
vi.mock("../../../../../src/backend/app/composition/shutdown-backup.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../../src/backend/app/composition/shutdown-backup.js")>(),
  backupNotedPeopleAtCleanShutdown: async () => { events.push("backup"); },
  noteShutdownBackup: () => {
    events.push("note");
    if (note.failure !== undefined) throw note.failure;
  },
}));

afterEach(() => {
  events.splice(0);
  note.failure = undefined;
  vi.restoreAllMocks();
});

function applicationStop(clock: ReturnType<typeof manualClock>, detach: DashboardRuntime["detach"]) {
  return composeApplicationStop({
    input: { lifetimeLock: {} } as unknown as DashboardComposeInput,
    profileRuntime: {
      storage: { session: { closeOnboarding: async () => undefined } },
      logout: { beginClose: () => undefined, close: async () => { events.push("store.close"); } },
    },
    listener: { close: async () => { events.push("transport.close"); } } as unknown as DashboardHttpListener,
    machine: { release: () => { events.push("machine.release"); } } as unknown as RuntimeAdmission,
    installation: { workspace: {} } as unknown as NonNullable<ReturnType<RuntimeAdmission["readInstallationContext"]>>,
    clock, retainedCustodyFailures: [], beginTransition: () => undefined,
    readSelectedRuntime: () => ({ detach }) as DashboardRuntime,
  });
}

it("writes one timestamped line per shutdown phase, each before its work", async () => {
  const clock = manualClock(new Date("2026-11-11T09:00:00.000Z"));
  const lines: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(line => {
    if (!String(line).includes("dashboard shutdown")) return true;
    lines.push(String(line));
    const parsed = JSON.parse(String(line)) as { ts: string; level: string; message: string; phase: string };
    assert.deepEqual(parsed, { ts: "2026-11-11T09:00:00.000Z", level: "info", message: "dashboard shutdown", phase: parsed.phase });
    events.push(`phase:${parsed.phase}`);
    return true;
  });
  const stop = applicationStop(clock, async () => { events.push("workers.detach"); });
  await stop();
  stdout.mockRestore();
  assert.deepEqual(events, ["note", "phase:closing transport", "transport.close", "phase:stopping workers", "workers.detach",
    "phase:closing store", "store.close", "machine.release", "phase:backing up", "backup", "phase:done"]);
  assert.ok(lines.every(line => line.endsWith("}\n")));
});

function dashboardShutdown(closeLanes: () => Promise<void>, prepareClosure = async () => { events.push("closurePreparation"); },
  notificationFailure?: Error) {
  return composeDashboardShutdown({
    profile: { token: "profile-token", runtime: {
      activity: { registerCommandActivity: () => undefined },
      logout: {
        beginClose: () => { events.push("beginClose"); },
        awaitClosurePreparation: prepareClosure,
        close: async () => { events.push("store.close"); },
        drainForLogout: async () => { events.push("logout.drain"); },
      },
    } },
    selected: {}, requireProducerClosure: () => undefined,
    notificationObserver: { stop: async () => {
      events.push("notifications.stop");
      if (notificationFailure) throw notificationFailure;
    }, status: () => undefined },
    loopDelayMonitor: { stop: () => undefined },
    stopTimeline: async () => { events.push("timeline.stop"); },
    readLanes: { close: closeLanes },
    diagnosticRetentionTimer: undefined, gateParkTimer: undefined, historyTimer: undefined,
    hub: { close: async () => { events.push("hub.close"); }, subscriptionsClosed: true },
    stopWorkerControl: async () => { events.push("workers.stop"); },
    takeWorkerStopFailures: () => [], stopLogWriter: async () => { events.push("logWriter.stop"); },
    shutdownRequested: Promise.resolve(), noteWriter: {},
    server: { close: async () => { events.push("transport.close"); }, port: 0 },
    custody: { transportClosed: false, failedClosures: [] },
  } as unknown as Parameters<typeof composeDashboardShutdown>[0]);
}

it("closes the read lanes after their readers stop and before the store closes", async () => {
  await dashboardShutdown(async () => { events.push("lanes.close"); }).stop();
  assert.deepEqual(events, ["beginClose", "transport.close", "timeline.stop", "notifications.stop", "hub.close", "lanes.close",
    "closurePreparation", "workers.stop", "store.close"]);
});

it("drains logout work before it stops the log writer, so queued debug rows commit before logout binds the store image", async () => {
  await dashboardShutdown(async () => { events.push("lanes.close"); }).drainForLogout();
  assert.deepEqual(events, ["logout.drain", "logWriter.stop"]);
});

it("keeps the store open and reports uncertain custody when the read lanes fail to close", async () => {
  const failure = new Error("read-lane-close-failed");
  await assert.rejects(dashboardShutdown(async () => { events.push("lanes.close"); throw failure; }).stop(),
    (error: unknown) => error instanceof RuntimeCustodyUncertainError);
  assert.ok(events.includes("lanes.close"));
  assert.equal(events.includes("store.close"), false);
  assert.equal(events.includes("closurePreparation"), false);
});

it("retains custody through application stop when worker exit reconciliation fails", async () => {
  const failure = new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED");
  const dashboard = dashboardShutdown(async () => { events.push("lanes.close"); }, async () => { throw failure; });
  const stop = applicationStop(manualClock(new Date("2026-11-11T09:00:00.000Z")), onStopFailure => dashboard.detach(onStopFailure));

  await assert.rejects(stop(), (error: unknown) => {
    assert.ok(error instanceof RuntimeCustodyUncertainError);
    assert.ok(error.cause instanceof RuntimeCustodyUncertainError);
    assert.equal(error.cause.cause, failure);
    return true;
  });
  assert.deepEqual(events, ["note", "transport.close", "beginClose", "transport.close", "timeline.stop", "notifications.stop", "hub.close",
    "lanes.close", "workers.stop"]);
});

it("finishes the stop and its backup, then reports the note it could not write", async () => {
  note.failure = new Error("backup-note-unwritable");
  const stop = applicationStop(manualClock(new Date("2026-11-11T09:00:00.000Z")), async () => { events.push("workers.detach"); });

  await assert.rejects(stop(), (error: unknown) => {
    assert.ok(error instanceof DashboardShutdownCompletedWithErrors);
    assert.deepEqual(error.errors, [note.failure]);
    return true;
  });
  assert.deepEqual(events, ["note", "transport.close", "workers.detach", "store.close", "machine.release", "backup"]);
});

it("rejects a witness refusal accompanied by an independent shutdown failure", async () => {
  const release = Object.assign(new Error("witness-write-admission-release-unproved"), { witnessAdmission: {
    disconnected: true, failedReply: true, refusal: { stage: "profile-registry", aborted: true, registryRefusal: "observation-changed" },
  } });
  const helper = Object.assign(new Error("runtime-control"), { code: "RUNTIME_CONTROL" });
  const code = Object.assign(new Error("witness-write-exit-code-1", { cause: helper }), { code: "WITNESS_WRITE_EXIT_CODE_1" });
  const exit = new Error("witness-write-admission-exited", { cause: code });
  const cancelled = Object.assign(new Error("health-observation-stopped"), { healthCancellation: "health-active-stop" });
  const closure = new AuthoritySourceClosureUnprovedError([release, exit, cancelled]);
  const sibling = new Error("read-lane-close-failed");
  const dashboard = dashboardShutdown(async () => { throw sibling; }, undefined, closure);
  const stop = applicationStop(manualClock(new Date("2026-11-11T09:00:00.000Z")), failure => dashboard.detach(failure));
  await assert.rejects(stop(), (error: unknown) => {
    assert.ok(error instanceof RuntimeCustodyUncertainError && error.cause instanceof RuntimeCustodyUncertainError);
    const producers = error.cause.cause;
    assert.ok(producers instanceof RuntimeCustodyUncertainError && producers.cause === closure && producers.errors[1] === sibling);
    assert.ok(dashboardStopOrigins(error).includes("witness-registry-observation-changed"));
    assert.equal(isShutdownRefusal(error), false);
    return true;
  });
  const wrap = (cause: Error) => new RuntimeCustodyUncertainError([cause]);
  const clean = wrap(wrap(wrap(closure)));
  assert.equal(isShutdownRefusal(clean), true);
  assert.equal(isShutdownRefusal(new RuntimeCustodyUncertainError([clean.cause, sibling])), false);
  assert.equal(isShutdownRefusal(wrap(new RuntimeCustodyUncertainError([wrap(closure), sibling]))), false);
  assert.equal(isShutdownRefusal(wrap(wrap(wrap(new AuthoritySourceClosureUnprovedError([release, exit, cancelled, sibling]))))), false);
});
