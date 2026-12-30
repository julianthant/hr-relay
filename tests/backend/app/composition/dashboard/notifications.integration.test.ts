import assert from "node:assert/strict";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHmac, randomUUID } from "node:crypto";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";
import { requireStoreWitness, storeOwner } from "../../../../../src/backend/storage/admission/stopped-store-witness.js";
import { hasUnprovedSourceClosure } from "../../../../../src/backend/storage/source-closure.js";
import { join } from "node:path";
import * as backendEntry from "../../../../../src/backend/app/host/backend-entry.js";
import { once } from "node:events";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { execFileSync } from "node:child_process";
import { createNotificationCompositionTestWorld, createTestTrustNotifications as createTrustNotifications } from "../../../../support/helpers/backend/notification-composition-world.js";
import { describe, expect, it, vi } from "vitest";
import { createTrustNotifications as createLiveNotifications, startNotificationPolling } from "../../../../../src/backend/app/composition/dashboard/notifications.js";
import { sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import * as notificationHealth from "../../../../../src/backend/app/composition/dashboard/notification-health.js";
import * as sources from "../../../../support/helpers/backend/notification-source-oracle.js";
import { syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { NOTIFICATION_SCAN_BENCH_ENTRY, notificationScanClick } from "../../../../../scripts/bench/notification-scan.js";

const { fixture, seedRun } = createNotificationCompositionTestWorld(() => createBoundProfileFixture({ sharedMachine: true }));

describe("canonical notification producers", () => {
  it("publishes gate and write occurrences once across observation restarts", async () => {
    const f = await fixture();
    try {
      seedRun(f, runRecordOf({ seed: 1, lifecycle: { state: "parked-gate", gateId: "confirm", parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
      const composition = () => createTrustNotifications({ database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader });
      await composition().observer.observe();
      const row = f.inbox.list("local-operator")[0]; f.inbox.markRead(row.notificationId, 1);
      await composition().observer.observe(); expect(f.inbox.get(row.notificationId)?.status).toBe("read"); expect(f.inbox.get(row.notificationId)?.count).toBe(1);
    } finally { await f.close(); }
  });
});

it.each(["proved", "unproved"])("stops after an unused prepared worker exits with closure %s", async proof => {
  const f = await fixture();
  const { observer } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
    ids: sequentialIdFactory("health"), reader: f.reader, stateRoot: f.root });
  const at = f.clock.now().toISOString();
  f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({
    concern: "wal-growth", observedAt: at, createdAt: at, active: false, occurrence: 0, samples: [],
  }));
  const owned = vi.spyOn(RuntimeLifetimeLock.prototype, "observeOwnedChildClosure");
  const closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
  const write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await observer.observe();
    f.clock.advanceWall(45_000);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(owned).toHaveBeenCalledOnce();
    const child = owned.mock.calls[0][0];
    expect((await once(child, "message"))[0]).toEqual({ kind: "request-admission" });
    expect((await once(child, "message"))[0]).toMatchObject({ kind: "ready" });
    const unproved = new Error("runtime-lifetime-child-close-unproved");
    if (proof === "unproved") closed.mockImplementationOnce(() => { throw unproved; });
    expect(child.kill("SIGKILL")).toBe(true);
    await expect(write.mock.results[0].value).rejects.toThrow(proof === "proved" ? "witness-write-outcome-unknown" : unproved.message);
    expect(closed).toHaveBeenCalledWith(child);
    if (proof === "proved") await expect(observer.stop()).resolves.toBeUndefined();
    else await expect(observer.stop()).rejects.toBe(unproved);
    expect(write).toHaveBeenCalledOnce();
    expect(f.db.authority.notificationHealth.get("wal-growth")?.observedAt).toBe(at);
    expect(f.db.authority.notificationHealth.get("disk-space")).toBeUndefined();
  } finally {
    vi.useRealTimers();
    owned.mockRestore();
    closed.mockRestore();
    write.mockRestore();
    await observer.stop();
    await f.close();
  }
});

it.each([
  { phase: "idle", fault: "deadline" },
  { phase: "active", fault: "exit" },
  { phase: "active", fault: "deadline" },
])("refuses clean stop when an $phase worker loses admission proof at $fault", async ({ phase, fault }) => {
  const f = await fixture();
  const admission = syntheticStateRoot(f.root);
  const { observer } = createTrustNotifications({ admission, database: f.db, clock: f.clock,
    ids: sequentialIdFactory("health"), reader: f.reader, stateRoot: f.root });
  const marker = join(f.root, "admitting");
  const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      if (path.includes("stopped-store-") && path.endsWith(".lock")) {
        fs.writeFileSync(${JSON.stringify(marker)}, "");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
      }
      unlink(path);
    };
    syncBuiltinESMExports();
  `;
  const argv = backendEntry.workerExecArgv();
  using _loader = vi.spyOn(backendEntry, "workerExecArgv").mockReturnValue([...argv, "--import", `data:text/javascript,${encodeURIComponent(preload)}`]);
  using owned = vi.spyOn(RuntimeLifetimeLock.prototype, "observeOwnedChildClosure");
  using closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
  using write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  const at = f.clock.now().toISOString();
  if (phase === "idle") f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({
    concern: "wal-growth", observedAt: at, createdAt: at, active: false, occurrence: 0, samples: [],
  }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pass = observer.observe();
    if (phase === "idle") {
      await pass;
      f.clock.advanceWall(45_000);
      await vi.advanceTimersByTimeAsync(45_000);
    }
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
    const child = owned.mock.calls[0][0];
    using send = vi.spyOn(child, "send");
    const sibling = new Error("runtime-lifetime-child-close-unproved");
    if (fault === "exit") closed.mockImplementationOnce(() => { throw sibling; });
    const expired = phase === "active" && fault === "deadline";
    if (expired) {
      await vi.advanceTimersByTimeAsync(60_000);
      await pass;
      await observer.observe();
    }
    const stop = expect(observer.stop()).rejects.toMatchObject({
      message: "authority-source-closure-unproved",
      errors: [
        { message: "witness-write-admission-release-unproved" },
        fault === "deadline" ? { message: "witness-write-startup-timeout" } : { message: "witness-write-admission-exited", cause: { code: "WITNESS_WRITE_EXIT_SIGNAL_SIGKILL" } },
        ...(expired ? [] : [{ message: "health-observation-stopped" }]),
        ...(fault === "exit" ? [sibling] : []),
      ],
    });
    if (fault === "exit") expect(child.kill("SIGKILL")).toBe(true);
    else if (!expired) await vi.advanceTimersByTimeAsync(60_000);
    await stop;
    await pass;
    await expect(observer.stop()).rejects.toThrow("authority-source-closure-unproved");
    expect(closed).toHaveBeenCalledWith(child);
    expect(child.signalCode).toBe("SIGKILL");
    expect(send).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
    expect(f.db.authority.notificationHealth.get("disk-space")).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});
function interruptHealthWorker(fault: string) {
  const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const unlink = fs.unlinkSync;
    const send = process.send;
    const fault = ${JSON.stringify(fault)};
    fs.unlinkSync = path => {
      if (path.includes("stopped-store-") && path.endsWith(".lock") && fault !== "reply") {
        if (["free", "prepared", "repeated", "pending-free", "unenrolled"].includes(fault)) unlink(path);
        if (fault === "replacement") {
          fs.writeFileSync(path + ".next", JSON.stringify({ nonce: "${randomUUID()}" }), { mode: 0o600 });
          fs.renameSync(path + ".next", path);
        }
        if (fault === "same-bytes") {
          const original = fs.statSync(path, { bigint: true });
          const bytes = fs.readFileSync(path);
          fs.writeFileSync(path + ".next", bytes, { mode: 0o600, flag: "wx" });
          const next = fs.statSync(path + ".next", { bigint: true });
          fs.renameSync(path + ".next", path);
          fs.writeFileSync(path + ".proof", [original.ino, next.dev, next.ino, bytes.toString("base64")].join(":"), { mode: 0o600 });
        }
        if (fault === "foreign") fs.writeFileSync(path, JSON.stringify({ nonce: "${randomUUID()}" }));
        process.exit(1);
      }
      unlink(path);
    };
    process.send = function (message, ...args) {
      if (fault === "reply" && message.kind === "settled") process.exit(1);
      return send.call(this, message, ...args);
    };
    syncBuiltinESMExports();
  `;
  const argv = backendEntry.workerExecArgv();
  return vi.spyOn(backendEntry, "workerExecArgv").mockReturnValue([...argv, "--import", `data:text/javascript,${encodeURIComponent(preload)}`]);
}
it.each(["proved", "unproved"])("reports one health failure with a free lock and %s child closure", async proof => {
  const f = await fixture();
  const admission = syntheticStateRoot(f.root);
  const store = storeOwner(admission, admission.profileBinding.profileId);
  const { observer } = createTrustNotifications({ admission, database: f.db, clock: f.clock,
    ids: sequentialIdFactory("b"), reader: f.reader, stateRoot: f.root });
  const changes = vi.fn();
  const unsubscribe = observer.onStatusChange(changes);
  using write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  using closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
  using loader = interruptHealthWorker("free");
  try {
    if (proof === "unproved") closed.mockImplementationOnce(() => { throw new Error("runtime-lifetime-child-close-unproved"); });
    await observer.observe();
    loader.mockRestore();
    expect(existsSync(join(store.control, `stopped-store-${admission.profileBinding.profileId}.lock`))).toBe(false);
    expect(observer.status()).toEqual({ state: "failed", code: "NOTIFICATION_OBSERVATION_FAILED", pending: 1 });
    expect(changes).toHaveBeenCalledOnce();
    await observer.observe();
    await observer.observe();
    if (proof === "proved") {
      expect(observer.status()).toEqual({ state: "ready", pending: 0 });
      expect(changes).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(2);
      expect(f.db.authority.notificationHealth.get("wal-growth")?.observedAt).toBe(f.clock.now().toISOString());
      return;
    }
    expect(changes).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(f.db.authority.notificationHealth.get("wal-growth")).toBeUndefined();
    const run = seedRun(f, runRecordOf({ seed: 1, lifecycle: { state: "parked-gate", gateId: "confirm",
      parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
    await observer.observeSources();
    expect(f.inbox.list("local-operator")).toHaveLength(1);
    expect(f.inbox.list("local-operator")[0].links).toContainEqual({ kind: "run", runId: run.envelope.runId });
    expect(observer.status().state).toBe("failed");
  } finally {
    unsubscribe();
    try {
      if (proof === "unproved") await expect(observer.stop()).rejects.toThrow("authority-source-closure-unproved");
      else await observer.stop();
    } finally { await f.close(); }
  }
});
it.each(["free", "prepared", "repeated"])("allows one health restart per successful write after a proved admission exit with %s", checkHealthExit);
it.each(["owned", "replacement", "same-bytes", "foreign", "pending", "pending-free", "missing", "unenrolled", "closure", "reply"])(
  "preserves health refusal after a helper exit with %s", checkHealthExit);
function replacementProof(lock: string) {
  const [originalInode, device, inode, bytes] = readFileSync(lock + ".proof", "utf8").split(":");
  expect(inode).not.toBe(originalInode);
  return () => {
    const status = statSync(lock, { bigint: true });
    expect(status.dev.toString()).toBe(device);
    expect(status.ino.toString()).toBe(inode);
    expect(readFileSync(lock, "base64")).toBe(bytes);
  };
}
async function checkHealthExit(fault: string) {
  const f = await fixture();
  const admission = syntheticStateRoot(f.root);
  const store = storeOwner(admission, admission.profileBinding.profileId);
  const current = requireStoreWitness(store, f.path);
  const lock = join(store.control, `stopped-store-${current.profileId}.lock`);
  const pin = join(store.control, `stopped-store-${current.profileId}.pin`);
  const original = readFileSync(pin);
  const hasPendingPin = ["pending", "pending-free"].includes(fault);
  const removed: string[] = [];
  function disturbWitness() {
    if (hasPendingPin) {
      const key = readFileSync(join(store.stateRoot, "machine", "authority-seal-key"));
      const value = { current, pending: { ...current, publication: randomUUID() } };
      const mac = createHmac("sha256", key).update("relay:stopped-store:pin:v1\0").update(canonicalJsonStringify(value)).digest("hex");
      writeFileSync(pin, canonicalJsonStringify({ value, mac }));
    }
    if (["missing", "unenrolled"].includes(fault)) {
      const image = join(store.stateRoot, "machine", `stopped-store-${current.profileId}.json`);
      for (const path of [pin, image, join(store.control, `stopped-store-${current.profileId}.enrolled`)]) {
        renameSync(path, path + ".held");
        removed.push(path);
      }
    }
  }
  const controller = new AbortController();
  const observe = notificationHealth.createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox,
    signal: controller.signal, read: async () => ({ freeBytes: fault === "reply" ? 2 ** 31 : 0, walBytes: 0, failedBackups: [], leaseExpired: false }) });
  using write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  using closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
  async function checkRefusal(failure: unknown) {
    const checkReplacement = fault === "same-bytes" ? replacementProof(lock) : undefined;
    checkReplacement?.();
    const before = ["pending-free", "unenrolled", "repeated"].includes(fault) ? undefined : readFileSync(lock);
    await expect(observe()).rejects.toThrow("authority-source-closure-unproved");
    await expect(observe()).rejects.toThrow("authority-source-closure-unproved");
    expect(write).toHaveBeenCalledTimes(fault === "repeated" ? 2 : 1);
    if (before) expect(readFileSync(lock)).toEqual(before);
    else expect(existsSync(lock)).toBe(false);
    checkReplacement?.();
    expect(hasUnprovedSourceClosure(failure)).toBe(fault !== "repeated");
    controller.abort();
    await expect(observe()).rejects.toThrow("authority-source-closure-unproved");
    if (checkReplacement) {
      checkReplacement();
      expect(write).toHaveBeenCalledOnce();
      expect(f.db.authority.notificationHealth.get("disk-space")).toBeUndefined();
      expect(f.inbox.list("local-operator")).toEqual([]);
    }
  }
  try {
    const health = f.db.authority.notificationHealth;
    const rows = () => ["disk-space", "wal-growth", "backup", "lease-stalled"].map(concern => health.get(concern));
    for (const attempt of fault === "free" ? [1, 3] : [1]) {
      if (attempt === 3) f.clock.advanceWall(60_000);
      const before = rows();
      closed.mockClear();
      using loader = interruptHealthWorker(fault);
      if (fault === "closure") closed.mockImplementationOnce(() => { throw new Error("runtime-lifetime-child-close-unproved"); });
      if (fault === "prepared") await observe("prepare");
      const pass: Promise<unknown> = fault === "prepared" ? Promise.resolve<unknown>(write.mock.results[0].value) : observe();
      if (fault === "reply") {
        await expect(pass).rejects.toThrow("witness-write-outcome-unknown");
        expect(health.get("disk-space")).toMatchObject({ occurrence: 0 });
        await observe();
        expect(write).toHaveBeenCalledOnce();
        break;
      }
      const failure: unknown = await pass.catch((error: unknown) => error);
      expect(failure).toMatchObject({ message: "authority-source-closure-unproved" });
      expect(closed).toHaveBeenCalledOnce();
      expect(hasUnprovedSourceClosure(failure)).toBe(true);
      expect(write).toHaveBeenCalledTimes(attempt);
      if (attempt === 1) {
        expect(f.inbox.list("local-operator")).toEqual([]);
        expect(health.get("disk-space")).toBeUndefined();
      } else expect(rows()).toEqual(before);
      disturbWitness();
      if (fault !== "repeated") loader.mockRestore();
      if (!["free", "prepared"].includes(fault)) return await checkRefusal(failure);
      expect(existsSync(lock)).toBe(false);
      await observe();
      expect(hasUnprovedSourceClosure(failure)).toBe(false);
      expect(write).toHaveBeenCalledTimes(attempt + 1);
      expect(existsSync(lock)).toBe(false);
      expect(health.get("disk-space")).toMatchObject({ active: true, occurrence: 1 });
      const at = f.clock.now().toISOString();
      const wal = health.get("wal-growth");
      assert.ok(wal);
      expect(wal.observedAt).toBe(at);
      expect(wal.samples).toContainEqual({ at, bytes: 0 });
      expect(f.inbox.list("local-operator")).toMatchObject([{ count: 1 }]);
    }
    controller.abort();
    await expect(observe()).resolves.toBeUndefined();
  } finally {
    controller.abort();
    if (existsSync(lock)) unlinkSync(lock);
    for (const path of removed) renameSync(path + ".held", path);
    if (hasPendingPin) writeFileSync(pin, original);
    await f.close();
  }
}

it("cancels a starting health worker after discovery before committing to publication", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const owned = vi.spyOn(RuntimeLifetimeLock.prototype, "observeOwnedChildClosure");
  const closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
  const reading = Promise.withResolvers<notificationHealth.NotificationHealthReading>();
  try {
    const pass = notificationHealth.createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox,
      signal: controller.signal, read: () => reading.promise })();
    reading.resolve({ freeBytes: 0, walBytes: 0, failedBackups: [], leaseExpired: false });
    await Promise.resolve();
    const child = owned.mock.calls[0][0];
    controller.abort();
    const cancelledBeforeReady = child.killed;
    await pass;
    expect(cancelledBeforeReady).toBe(true);
    expect(closed).toHaveBeenCalledWith(child);
    expect(f.inbox.list("local-operator")).toEqual([]);
    expect(f.db.authority.notificationHealth.get("disk-space")).toBeUndefined();
  } finally {
    controller.abort();
    owned.mockRestore();
    closed.mockRestore();
    await f.close();
  }
});

it("keeps the failure of an exited prepared worker when publication starts before stop", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const owned = vi.spyOn(RuntimeLifetimeLock.prototype, "observeOwnedChildClosure");
  const write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  const observe = notificationHealth.createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox,
    signal: controller.signal, read: async () => ({ freeBytes: 0, walBytes: 0, failedBackups: [], leaseExpired: false }) });
  f.inbox.onPublication(() => controller.abort());
  try {
    await observe("prepare");
    const child = owned.mock.calls[0][0];
    expect((await once(child, "message"))[0]).toEqual({ kind: "request-admission" });
    expect((await once(child, "message"))[0]).toMatchObject({ kind: "ready" });
    expect(child.kill("SIGKILL")).toBe(true);
    await expect(write.mock.results[0].value).rejects.toThrow("witness-write-outcome-unknown");
    await expect(observe()).rejects.toThrow("witness-write-outcome-unknown");
    expect(controller.signal.aborted).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(f.inbox.list("local-operator")).toHaveLength(1);
    expect(f.db.authority.notificationHealth.get("disk-space")).toBeUndefined();
  } finally {
    controller.abort();
    owned.mockRestore();
    write.mockRestore();
    await f.close();
  }
});

it("prepares one worker before the next sample without recording health early and joins it on stop", async () => {
  const f = await fixture();
  const { observer } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
    ids: sequentialIdFactory("health"), reader: f.reader, stateRoot: f.root });
  const write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await observer.observe();
    const first = f.db.authority.notificationHealth.get("wal-growth");
    f.clock.advanceWall(45_000);
    await vi.advanceTimersByTimeAsync(45_000);
    await observer.observe();
    expect(write).toHaveBeenCalledTimes(2);
    expect(f.db.authority.notificationHealth.get("wal-growth")).toEqual(first);
    await observer.stop();
    await expect(write.mock.results[1].value).rejects.toThrow();
    expect(f.db.authority.notificationHealth.get("wal-growth")).toEqual(first);
  } finally {
    await observer.stop();
    vi.useRealTimers();
    write.mockRestore();
    await f.close();
  }
});

it.each([
  { scenario: "when the sample is nearly due", ageAtResume: 59_000, wallAdvance: 1000 },
  { scenario: "after a forward wall-clock correction", ageAtResume: 1000, wallAdvance: 60_000 },
])("resumes polling from the persisted storage-health sample $scenario", async ({ ageAtResume, wallAdvance }) => {
  const f = await fixture();
  const compose = () => createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
    ids: sequentialIdFactory("health"), reader: f.reader, stateRoot: f.root }).observer;
  try {
    const first = compose();
    try { await first.observe(); } finally { await first.stop(); }
    const sampledAt = () => f.db.authority.notificationHealth.get("wal-growth")?.observedAt;
    const original = f.clock.now().toISOString();
    expect(sampledAt()).toBe(original);
    f.clock.advanceWall(ageAtResume);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const resumed = compose();
    const write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
    const timer = startNotificationPolling(f.db, f.clock, resumed);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sampledAt()).toBe(original);
      f.clock.advanceWall(wallAdvance);
      f.clock.advanceMonotonic(1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(write).toHaveBeenCalledTimes(1);
      await write.mock.results[0].value;
      expect(sampledAt()).toBe(f.clock.now().toISOString());
    } finally {
      clearInterval(timer);
      await resumed.stop();
      vi.useRealTimers();
    }
  } finally { await f.close(); }
});

it("publishes changed sources within one second while health is in flight and skips idle and unrelated ticks", async () => {
  const f = await fixture();
  const inspected = Promise.withResolvers<void>();
  const health = vi.spyOn(notificationHealth, "readNotificationHealth").mockImplementation(async () => { await inspected.promise; throw new Error("fixture inspection stopped"); });
  const read = vi.spyOn(sources, "readNotificationSources");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { observer } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
    ids: sequentialIdFactory("b"), reader: f.reader, stateRoot: f.root });
  const timer = startNotificationPolling(f.db, f.clock, observer);
  try {
    expect(health).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false,
      occurrence: 0, observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);

    const run = seedRun(f, runRecordOf({ seed: 8, lifecycle: { state: "parked-gate", gateId: "confirm",
      parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.inbox.list("local-operator").flatMap(row => row.links)).toContainEqual({ kind: "run", runId: run.envelope.runId });
    expect(health).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    const reads = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(reads);

    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      const { changes } = db.prepare("DELETE FROM notifications WHERE id=?").run(process.argv[2]);
      db.close();
      if (changes !== 1) throw new Error("expected one removed notification");
    `, f.path, f.inbox.list("local-operator")[0].notificationId]);
    expect(f.inbox.list("local-operator")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.inbox.list("local-operator").flatMap(row => row.links)).toContainEqual({ kind: "run", runId: run.envelope.runId });
  } finally {
    clearInterval(timer);
    inspected.resolve();
    await observer.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await f.close();
  }
});

it("coalesces sustained polling churn into one rerun, lets the queued click through, and publishes each occurrence once", async () => {
  const f = await fixture();
  const lanes = createDashboardReadHost({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
    lanes: ["navigation", "model"], entry: NOTIFICATION_SCAN_BENCH_ENTRY });
  const model = lanes.model;
  if (model === undefined) throw new Error("missing notification model");
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const scansDone = Promise.withResolvers<void>();
  const allPublished = Promise.withResolvers<void>();
  const order: string[] = [];
  let scans = 0;
  const open: typeof model.open = async (definition, ...args) => {
    expect(definition).toBe("notifications");
    expect(args).toEqual([expect.any(AbortSignal)]);
    expect(args[0].aborted).toBe(false);
    const scan = ++scans;
    const body = await model.open(definition, ...args);
    started.resolve();
    await release.promise;
    order.push(`scan ${scan}`);
    if (scan === 2) scansDone.resolve();
    return body;
  };
  const { observer, inbox } = createLiveNotifications({ database: f.db, clock: f.clock,
    ids: sequentialIdFactory("b"), reader: f.reader, readLanes: { model: { ...model, open } } });
  const expected: string[] = [];
  const published: string[] = [];
  const stopListening = inbox.onPublication(({ event }) => {
    if (event.kind !== "gate-opened") return;
    published.push(event.runId);
    if (published.length === expected.length) allPublished.resolve();
  });
  const gate = (seed: number) => {
    const { envelope: { runId } } = seedRun(f, runRecordOf({ seed, lifecycle: { state: "parked-gate", gateId: "confirm",
      parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
    expected.push(runId);
    return runId;
  };
  let timer: ReturnType<typeof startNotificationPolling> | undefined;
  const track = vi.spyOn(f.db.changes, "trackAuthorityTables");
  const list = vi.spyOn(f.reader, "list");
  try {
    await lanes.ready;
    const first = gate(1);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    timer = startNotificationPolling(f.db, f.clock, observer);
    await started.promise;
    const click = lanes.read(notificationScanClick, { runId: first }).then(reply => {
      order.push("click");
      expect(JSON.parse(reply.body)).toBe("present");
    });
    for (let seed = 2; seed <= 8; seed++) {
      f.clock.advanceWall(1000);
      gate(seed);
      vi.advanceTimersByTime(1000);
    }
    await click;
    expect(scans).toBe(1);
    release.resolve();
    await Promise.all([click, scansDone.promise, allPublished.promise]);
    await observer.stop();
    expect(scans).toBe(2);
    expect(order).toEqual(["click", "scan 1", "scan 2"]);
    expect(published.toSorted()).toEqual(expected.toSorted());
    expect(f.inbox.list("local-operator").map(row => row.count)).toEqual(Array<number>(expected.length).fill(1));
    expect(track).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    if (timer !== undefined) clearInterval(timer);
    vi.useRealTimers();
    list.mockRestore();
    track.mockRestore();
    stopListening();
    await observer.stop();
    await lanes.close();
    await f.close();
  }
});

it("refuses live observer construction without model lanes", async () => {
  const f = await fixture();
  try {
    const input = { database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader, readLanes: {} };
    Reflect.deleteProperty(input, "readLanes");
    expect(() => createLiveNotifications(input)).toThrow("notification-model-missing");
  } finally { await f.close(); }
});
