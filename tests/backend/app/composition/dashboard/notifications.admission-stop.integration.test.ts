import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { composeDashboardShutdown } from "../../../../../src/backend/app/composition/dashboard/shutdown-custody.js";
import * as backendEntry from "../../../../../src/backend/app/host/backend-entry.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { requireStoreWitness, storeOwner } from "../../../../../src/backend/storage/admission/stopped-store-witness.js";
import { hasUnprovedSourceClosure } from "../../../../../src/backend/storage/source-closure.js";
import { StorageHealthConcernSchema } from "../../../../../src/rules/notifications/notification-triggers.js";
import { sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { createNotificationCompositionTestWorld, createTestTrustNotifications } from "../../../../support/helpers/backend/notification-composition-world.js";
import { syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";

const { fixture } = createNotificationCompositionTestWorld(() => createBoundProfileFixture({ sharedMachine: true }));
type Outcome = "cancel" | "reply" | "silent" | "before-stop" | "after-stop";

function holdReady(marker: string, outcome: Outcome, registry?: { fault: string; path: string; lock: string }) {
  const preload = `
    import fs, { existsSync, writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { dirname, join } from "node:path";
    const send = process.send;
    const marker = ${JSON.stringify(marker)};
    const outcome = ${JSON.stringify(outcome)};
    const registryFault = ${JSON.stringify(registry?.fault)};
    const registryPath = ${JSON.stringify(registry?.path)};
    const machineLock = ${JSON.stringify(registry?.lock)};
    let granted = false;
    let acquired = false;
    let crossed = false;
    process.on("message", message => { if (message.kind === "admit") granted = true; });
    const unlink = fs.unlinkSync;
    const open = fs.openSync;
    const readFile = fs.readFileSync;
    let registryDescriptor;
    fs.unlinkSync = function (path) {
      const result = unlink.call(this, path);
      if (granted && path === machineLock) acquired = true;
      return result;
    };
    fs.openSync = function (path, ...args) {
      if (registryFault !== undefined && granted && acquired && !crossed && path === registryPath) {
        crossed = true;
        writeFileSync(marker, "");
        if (outcome === "after-stop") {
          const deadline = performance.now() + 10000;
          while (!existsSync(marker + ".release")) {
            if (performance.now() > deadline) throw new Error("registry-barrier-expired");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
        }
        if (registryFault === "observation-changed") {
          writeFileSync(join(dirname(dirname(path)), "synthetic-registry-change"), "");
        }
      }
      const descriptor = open.call(this, path, ...args);
      if (crossed && path === registryPath) registryDescriptor = descriptor;
      return descriptor;
    };
    fs.readFileSync = function (path, ...args) {
      if (registryDescriptor !== undefined && path === registryDescriptor && registryFault !== "observation-changed") {
        if (registryFault === "non-error") throw { detail: "Synthetic private data" };
        const error = new Error(registryFault);
        error.stack = "runtime-control: profile-registry-observation-changed";
        throw error;
      }
      return readFile.call(this, path, ...args);
    };
    syncBuiltinESMExports();
    process.send = function (message, ...args) {
      if (outcome === "before-stop" && message.kind === "failed") {
        return send.call(this, message, error => {
          const held = setInterval(() => {
            if (!existsSync(marker + ".release")) return;
            clearInterval(held);
            args[0](error);
          }, 5);
        });
      }
      if (message.kind !== "ready") return send.call(this, message, ...args);
      writeFileSync(marker, "");
      if (outcome === "before-stop") {
        args[0](new Error("synthetic-private-token"));
        return true;
      }
      const waiting = setInterval(() => {
        if (!existsSync(marker + ".release")) return;
        clearInterval(waiting);
        if (outcome === "silent") process.exit(1);
        if (outcome === "after-stop") {
          args[0](new Error("synthetic-private-token"));
          return;
        }
        if (outcome === "reply") {
          args[0](new Error("authority-writer-busy", { cause: new Error("synthetic-private-token") }));
          return;
        }
        send.call(this, message, ...args);
      }, 5);
      return true;
    };
  `;
  const argv = backendEntry.workerExecArgv();
  return vi.spyOn(backendEntry, "workerExecArgv").mockReturnValue([...argv, "--import", `data:text/javascript,${encodeURIComponent(preload)}`]);
}

function shutdown(notificationObserver: ReturnType<typeof createTestTrustNotifications>["observer"], selected: string, resources: DisposableStack) {
  const close = vi.fn(async () => undefined);
  const prepare = vi.fn(async () => undefined);
  const activity = vi.fn<Parameters<typeof composeDashboardShutdown>[0]["profile"]["runtime"]["activity"]["registerCommandActivity"]>();
  const unexpected = (): never => { throw new Error("unexpected-note"); };
  const timer = resources.use(setInterval(unexpected, 60_000));
  const dashboard = composeDashboardShutdown({
    profile: { token: "synthetic", runtime: {
      activity: { registerCommandActivity: activity },
      logout: { beginClose: () => undefined, awaitClosurePreparation: prepare, close, drainForLogout: async () => undefined },
    } },
    selected, requireProducerClosure: () => undefined, notificationObserver,
    loopDelayMonitor: { stop: () => undefined }, stopTimeline: async () => undefined,
    readLanes: { close: async () => undefined },
    diagnosticRetentionTimer: timer, gateParkTimer: timer, historyTimer: timer,
    hub: { close: async () => undefined, subscriptionsClosed: true },
    stopWorkerControl: async () => undefined, takeWorkerStopFailures: () => [], stopLogWriter: async () => undefined,
    shutdownRequested: Promise.resolve(),
    noteWriter: { emitNote: unexpected, emitRunLog: unexpected, emitRunNote: unexpected, emitRunAction: unexpected },
    server: { close: async () => undefined, port: 0 },
    custody: { transportClosed: false, failedClosures: [] },
  });
  return { dashboard, close, prepare, producer: activity.mock.calls[0][1] };
}

async function stopDuringAdmission(phase: string, outcome: Outcome,
  registry?: { fault: string; category: string; causes: string[] }) {
  const f = await fixture();
  await using _fixture = { [Symbol.asyncDispose]: f.close };
  const admission = syntheticStateRoot(f.root);
  const selected = admission.profileBinding.profileId;
  const store = storeOwner(admission, selected);
  const { observer } = createTestTrustNotifications({ admission, database: f.db, clock: f.clock,
    ids: sequentialIdFactory("health"), reader: f.reader, stateRoot: f.root });
  const marker = join(f.root, "before-ready");
  using _loader = holdReady(marker, outcome, registry === undefined ? undefined : {
    fault: registry.fault, path: join(store.stateRoot, "machine", "profiles.json"), lock: join(store.control, ".installation-mutation.lock"),
  });
  using owned = vi.spyOn(RuntimeLifetimeLock.prototype, "observeOwnedChildClosure");
  using closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
  using write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  const lifetime = admission.lifetime;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("missing-root-lifetime");
  const share = lifetime.share.bind(lifetime);
  await using children = new AsyncDisposableStack();
  const trace = (child: Parameters<typeof lifetime.share>[0]) => children.use(vi.spyOn(child, "send"));
  const sends: ReturnType<typeof trace>[] = [];
  let drain: () => Promise<void> | void = () => observer.stop();
  await using _drain = { async [Symbol.asyncDispose]() { await drain(); } };
  using resources = new DisposableStack();
  let failedReply = false;
  let failedMessage: unknown;
  using transfers = vi.spyOn(lifetime, "share").mockImplementation(child => {
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
    children.defer(() => exited);
    resources.defer(() => {
      if (child.exitCode === null && child.signalCode === null && !child.kill("SIGKILL")) throw new Error("health-helper-stop-failed");
    });
    child.on("message", (message: unknown) => {
      if (typeof message === "object" && message !== null && "kind" in message && message.kind === "failed") {
        failedReply = true;
        failedMessage = message;
      }
    });
    sends.push(trace(child));
    return share(child);
  });
  {
    using _timers = { [Symbol.dispose]() { vi.useRealTimers(); } };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const at = f.clock.now().toISOString();
    if (phase === "prepared") f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({
      concern: "wal-growth", observedAt: at, createdAt: at, active: false, occurrence: 0, samples: [],
    }));
    const health = () => StorageHealthConcernSchema.options.map(concern => f.db.authority.notificationHealth.get(concern));
    const before = health();
    const generation = f.db.changeKey().authorityGeneration;
    const witness = requireStoreWitness(store, f.path);
    const pin = join(store.control, `stopped-store-${selected}.pin`);
    const image = join(store.stateRoot, "machine", `stopped-store-${selected}.json`);
    const original = [pin, image].map(path => readFileSync(path));
    const pass = observer.observe();
    if (phase === "prepared") {
      await pass;
      f.clock.advanceWall(45_000);
      await vi.advanceTimersByTimeAsync(45_000);
    }
    await vi.waitFor(() => {
      expect(existsSync(marker)).toBe(true);
      if (outcome === "before-stop") expect(failedReply).toBe(true);
    }, { timeout: 10_000 });
    const child = owned.mock.calls[0][0];
    const sent = () => sends[0].mock.calls.map(([message]) => {
      if (typeof message !== "object" || message === null || !("kind" in message)) return "payload";
      if (message.kind === "runtime-lifetime-lock") return "lock";
      if (message.kind === "admit" && "profileId" in message && message.profileId === selected && Object.keys(message).length === 2) return "grant";
      if (message.kind === "cancel" && Object.keys(message).length === 1) return "cancel";
      return "unexpected";
    });
    const { dashboard, prepare, close, producer } = shutdown(observer, selected, resources);
    expect(failedReply).toBe(outcome === "before-stop");
    expect(write.mock.calls[0][1]?.aborted).toBe(false);
    const stopped = dashboard.stop();
    drain = () => stopped;
    const pending = producer.hasUnquiescedWork(selected);
    const aborted = write.mock.calls[0][1]?.aborted;
    const beforeRelease = sent();
    writeFileSync(marker + ".release", "");
    const failure: unknown = await stopped.catch((error: unknown) => error);
    drain = () => undefined;
    expect(pending).toBe(true);
    expect(aborted).toBe(true);
    expect(beforeRelease).toEqual(["lock", "grant"]);
    await pass;
    if (registry !== undefined) {
      expect(failedMessage).toEqual({ kind: "failed", stage: "profile-registry", registryRefusal: registry.category, causes: registry.causes });
    }
    if (outcome === "cancel") {
      expect(failure).toBeUndefined();
      await expect(observer.stop()).resolves.toBeUndefined();
      await expect(dashboard.detach()).resolves.toBeUndefined();
      await expect(dashboard.stop()).resolves.toBeUndefined();
      expect(prepare).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(2);
    } else {
      expect(failure).toMatchObject({ code: "RUNTIME_CUSTODY_UNCERTAIN" });
      expect(hasUnprovedSourceClosure(failure)).toBe(true);
      const refusal: unknown = await observer.stop().catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        message: "authority-source-closure-unproved",
        errors: [
          { message: "witness-write-admission-release-unproved", witnessAdmission: { disconnected: true, failedReply: outcome !== "silent",
            ...(registry === undefined ? {} : { refusal: { stage: "profile-registry", aborted: outcome === "after-stop", registryRefusal: registry.category } }) } },
          { message: "witness-write-admission-exited", cause: { code: "WITNESS_WRITE_EXIT_CODE_1" } },
          { message: "health-observation-stopped", healthCancellation: `health-${phase}-stop` },
        ],
      });
      await expect(observer.stop()).rejects.toBe(refusal);
      await expect(dashboard.stop()).rejects.toMatchObject({ code: "RUNTIME_CUSTODY_UNCERTAIN" });
      expect(prepare).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    }
    expect(producer.hasUnquiescedWork(selected)).toBe(outcome !== "cancel");
    expect(child.exitCode).toBe(outcome === "cancel" ? 0 : 1);
    expect(child.signalCode).toBeNull();
    expect(owned).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledExactlyOnceWith(child);
    expect(write).toHaveBeenCalledOnce();
    expect(transfers).toHaveBeenCalledOnce();
    expect(sent()).toEqual(outcome === "cancel" ? ["lock", "grant", "cancel"] : ["lock", "grant"]);
    expect(health()).toEqual(before);
    expect(f.inbox.list("local-operator")).toEqual([]);
    expect(f.db.changeKey().authorityGeneration).toBe(generation);
    expect(existsSync(join(store.control, `stopped-store-${selected}.lock`))).toBe(false);
    expect(requireStoreWitness(store, f.path)).toEqual(witness);
    expect([pin, image].every((path, index) => readFileSync(path).equals(original[index]))).toBe(true);
    if (failure === undefined) return [];
    const { dashboardStopOrigins } = await import("../../../../support/helpers/backend/dashboard-stop-origins.js");
    return dashboardStopOrigins(failure);
  }
}

it.each(["active", "prepared"])("distinguishes verified cancellation from both pre-ready exits during %s health shutdown", async phase => {
  expect(await stopDuringAdmission(phase, "cancel")).toEqual([]);
  const silent = await stopDuringAdmission(phase, "silent");
  const reply = await stopDuringAdmission(phase, "reply");
  const common = ["custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "witness-write-admission-release-unproved", "witness-write-admission-exited", "health-observation-stopped", "witness-write-exit-code-1"];
  const observed = [`health-${phase}-stop`, "witness-admitting", "witness-disconnect-observed"];
  expect(silent).toEqual([...common, ...observed, "witness-failed-reply-unobserved"]);
  expect(reply).toEqual([...common, "authority-writer-busy", ...observed, "witness-failed-reply-received", "witness-filtered-1",
    "witness-stage-ready-reply", "witness-reply-after-stop"]);
});

it.each(["before-stop", "after-stop"] as const)("locates one filtered admission refusal received %s during active health shutdown", async order => {
  expect(await stopDuringAdmission("active", order)).toEqual([
    "custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "witness-write-admission-release-unproved", "witness-write-admission-exited", "health-observation-stopped", "witness-write-exit-code-1",
    "health-active-stop", "witness-admitting", "witness-disconnect-observed", "witness-failed-reply-received", "witness-filtered-1",
    "witness-stage-ready-reply", `witness-reply-${order}`,
  ]);
});

it.each(["before-stop", "after-stop"] as const)("classifies a real after-grant registry observation refusal received %s", async order => {
  expect(await stopDuringAdmission("active", order, {
    fault: "observation-changed", category: "observation-changed", causes: ["runtime-control"],
  })).toEqual([
    "custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "witness-write-admission-release-unproved", "witness-write-admission-exited", "health-observation-stopped", "witness-write-exit-code-1",
    "health-active-stop", "witness-admitting", "witness-disconnect-observed", "witness-failed-reply-received", "witness-filtered-1",
    "witness-stage-profile-registry", "witness-registry-observation-changed", `witness-reply-${order}`,
  ]);
});

it.each([
  { label: "locator", fault: "runtime-control: profile-machine-authority-changed", category: "locator-changed", causes: ["runtime-control"] },
  { label: "continuity", fault: "runtime-control: profile-registry-continuity-mismatch", category: "continuity-mismatch", causes: ["runtime-control"] },
  { label: "publication", fault: "runtime-control: profile-registry-publication-pending", category: "publication-pending", causes: ["runtime-control"] },
  { label: "suffix", fault: "runtime-control: profile-registry-observation-changed synthetic-private-data", category: "other", causes: ["runtime-control"] },
  { label: "non-error", fault: "non-error", category: "other", causes: ["cause-unknowncause"] },
  { label: "nonreportable-private-text",
    fault: "synthetic-private-token: Synthetic private text /synthetic/private/path runtime-control: profile-registry-observation-changed",
    category: "other", causes: ["synthetic-private-token"] },
])("masks $label registry read errors as $category without changing its causes", async registry => {
  expect(await stopDuringAdmission("active", "before-stop", registry)).toEqual([
    "custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "witness-write-admission-release-unproved", "witness-write-admission-exited", "health-observation-stopped", "witness-write-exit-code-1",
    "health-active-stop", "witness-admitting", "witness-disconnect-observed", "witness-failed-reply-received", "witness-filtered-1",
    "witness-stage-profile-registry", `witness-registry-${registry.category}`, "witness-reply-before-stop",
  ]);
});

it("retains the fixed generic cause for a private-text registry error without exposing its text or forged stack", async () => {
  expect(await stopDuringAdmission("active", "before-stop", {
    fault: "Synthetic private text /synthetic/private/path runtime-control: profile-registry-observation-changed",
    category: "other", causes: ["cause-error"],
  })).toEqual([
    "custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "witness-write-admission-release-unproved", "witness-write-admission-exited", "health-observation-stopped", "witness-write-exit-code-1",
    "cause-error", "health-active-stop", "witness-admitting", "witness-disconnect-observed", "witness-failed-reply-received",
    "witness-stage-profile-registry", "witness-registry-other", "witness-reply-before-stop",
  ]);
});
