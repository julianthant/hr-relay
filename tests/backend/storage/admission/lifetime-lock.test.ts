import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, Server } from "node:net";
import { afterEach, it, onTestFinished, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { noteWorkspaceStop } from "../../../../src/backend/app/bootstrap/workspace-stop.js";
import * as privatePaths from "../../../../src/backend/storage/private-path.js";
import { assertOfflineMaintenanceOperation, isOfflineMaintenanceOperationActive, offlineMaintenanceWorkspace,
  OfflineMaintenanceOperationUnavailableError, RuntimeLifetimeLock, RuntimeLifetimeLockReleasedError,
  WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../../../../src/backend/storage/admission/lifetime-lock.js";

vi.mock("node:net", async importOriginal => {
  const net = await importOriginal<typeof import("node:net")>();
  return { ...net, createServer: vi.fn() };
});
afterEach(() => { vi.restoreAllMocks(); });

async function heldLock() {
  const server = new Server();
  let listening = false, closes = 0;
  Object.defineProperty(server, "listening", { get: () => listening });
  vi.spyOn(server, "listen").mockImplementation(() => {
    listening = true;
    queueMicrotask(() => server.emit("listening"));
    return server;
  });
  vi.spyOn(server, "address").mockReturnValue({ address: "127.0.0.1", family: "IPv4", port: 12345 });
  vi.spyOn(server, "close").mockImplementation(callback => {
    listening = false; closes++;
    queueMicrotask(() => callback?.());
    return server;
  });
  vi.mocked(createServer).mockReturnValue(server);
  const lock = await RuntimeLifetimeLock.acquire(0);
  const workspace = realpathSync(process.cwd());
  lock.initializeWorkspace(workspace, () => {});
  return { lock, workspace, closes: () => closes };
}

it("rejects structural maintenance authority before invoking supplied methods", () => {
  let calls = 0;
  const forged: OfflineMaintenanceOperation = Object.freeze({
    operationId: "11111111-1111-4111-8111-111111111111",
    assertHeld() { calls++; }, assertAvailable() { calls++; }, consume() { calls++; }, release() { calls++; },
  });
  assert.equal(isOfflineMaintenanceOperationActive(forged), false);
  assert.throws(() => offlineMaintenanceWorkspace(forged), OfflineMaintenanceOperationUnavailableError);
  assert.throws(() => assertOfflineMaintenanceOperation(forged, "/fixture"), OfflineMaintenanceOperationUnavailableError);
  assert.equal(calls, 0);
});

it("excludes runtime effects during exact maintenance and drains before releasing the listener", async () => {
  const f = await heldLock();
  const operation = f.lock.beginOfflineMaintenance(f.workspace);
  assert.equal(Object.isFrozen(operation), true);
  assert.equal(isOfflineMaintenanceOperationActive(operation), true);
  assert.equal(offlineMaintenanceWorkspace(operation), f.workspace);
  assert.throws(() => f.lock.assertRuntimeAvailable(), OfflineMaintenanceOperationUnavailableError);
  operation.consume();
  assert.throws(() => operation.consume(), { reason: "offline-maintenance-already-consumed" });
  assert.throws(() => assertOfflineMaintenanceOperation({ ...operation }, f.workspace), OfflineMaintenanceOperationUnavailableError);
  const closing = f.lock.close();
  await Promise.resolve();
  assert.equal(f.closes(), 0);
  operation.assertHeld();
  operation.release();
  operation.release();
  await closing;
  assert.equal(f.closes(), 1);
  assert.equal(isOfflineMaintenanceOperationActive(operation), false);
  assert.throws(() => operation.assertHeld(), OfflineMaintenanceOperationUnavailableError);
  assert.throws(() => f.lock.assertRuntimeAvailable(), RuntimeLifetimeLockReleasedError);
});

it("waits for child close rather than child exit or disconnect", async () => {
  const f = await heldLock();
  const child = new ChildProcess();
  Object.defineProperty(child, "connected", { value: true });
  Object.defineProperty(child, "send", { value: (_message: unknown, handle: unknown, sent: (error: Error | null) => void) => {
    assert.ok(handle instanceof Server);
    sent(null);
  } });
  await f.lock.share(child);
  const closing = f.lock.close();
  assert.throws(() => f.lock.share(child), /runtime-lifetime-closing/u);
  assert.throws(() => f.lock.assertRuntimeAvailable(), RuntimeLifetimeLockReleasedError);
  child.emit("exit", 0, null);
  child.emit("disconnect");
  await Promise.resolve();
  assert.equal(f.closes(), 0);
  f.lock.assertHeld();
  child.emit("close", 0, null);
  await closing;
  assert.equal(f.closes(), 1);
});

it("retains the exact source failure through repeated close attempts and ignores ordinary errors", async () => {
  const clean = await heldLock();
  clean.lock.retainSourceClosure(new Error("ordinary failure"));
  await clean.lock.close(); assert.equal(clean.closes(), 1);
  const held = await heldLock(), failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic native source close")]);
  held.lock.retainSourceClosure(failure);
  held.lock.retainSourceClosure(new Error("safe projection wrapper", { cause: failure }));
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(held.lock.close(), error => error === failure);
  assert.throws(() => held.lock.assertRuntimeAvailable(), error => error === failure);
  assert.throws(() => held.lock.assertAdmissionOperation(undefined, held.workspace), error => error === failure);
  assert.throws(() => held.lock.beginOfflineMaintenance(held.workspace), error => error === failure);
  held.lock.assertHeld(); assert.equal(held.closes(), 0);
});

for (const drain of ["child", "maintenance"] as const) it(`retains a source failure arriving during ${drain} drain before closing the listener`, async () => {
  const held = await heldLock(), failure = new AuthoritySourceClosureUnprovedError([new Error("source close during drain")]);
  let finish: () => void;
  if (drain === "child") {
    const child = new ChildProcess(); Object.defineProperty(child, "connected", { value: true });
    Object.defineProperty(child, "send", { value: (_message: unknown, _handle: unknown, sent: (error: Error | null) => void) => sent(null) });
    await held.lock.share(child); finish = () => { child.emit("close", 0, null); };
  } else {
    const operation = held.lock.beginOfflineMaintenance(held.workspace);
    finish = () => {
      assert.throws(() => operation.release(), error => error === failure);
      assert.equal(isOfflineMaintenanceOperationActive(operation), true);
    };
  }
  const closing = held.lock.close(); await Promise.resolve();
  held.lock.retainSourceClosure(failure); finish();
  await assert.rejects(closing, error => error === failure);
  await assert.rejects(held.lock.close(), error => error === failure);
  held.lock.assertHeld(); assert.equal(held.closes(), 0);
});

it("keeps an inherited worker listener held after a private source failure", async () => {
  const held = await heldLock();
  const server: unknown = vi.mocked(createServer).mock.results.at(-1)?.value;
  assert.ok(server instanceof Server);
  const send = Object.getOwnPropertyDescriptor(process, "send"), connected = Object.getOwnPropertyDescriptor(process, "connected"), before = new Set(process.listeners("disconnect"));
  Object.defineProperty(process, "send", { value() {}, configurable: true });
  Object.defineProperty(process, "connected", { value: true, configurable: true });
  try {
    const receiving = WorkerRuntimeLifetimeLock.receive(12345, () => {});
    process.emit("message", { kind: "runtime-lifetime-lock", port: 12345, workspace: held.workspace }, server);
    const worker = await receiving, failure = new AuthoritySourceClosureUnprovedError([new Error("worker native source close")]);
    worker.retainSourceClosure(failure);
    Object.defineProperty(process, "connected", { value: false, configurable: true });
    worker.assertHeld(); assert.throws(() => worker.assertRuntimeAvailable(), error => error === failure);
    assert.equal(held.closes(), 0);
  } finally {
    for (const listener of process.listeners("disconnect")) if (!before.has(listener)) process.removeListener("disconnect", listener);
    if (send === undefined) Reflect.deleteProperty(process, "send"); else Object.defineProperty(process, "send", send);
    if (connected === undefined) Reflect.deleteProperty(process, "connected"); else Object.defineProperty(process, "connected", connected);
  }
});

it("hands the released slot to one exact unconsumed successor and keeps close waiting for it", async () => {
  const f = await heldLock();
  const operation = f.lock.beginOfflineMaintenance(f.workspace);
  assert.throws(() => f.lock.handOffOfflineMaintenance(operation, "/elsewhere"), { reason: "offline-maintenance-unissued" });
  const handoff = f.lock.handOffOfflineMaintenance(operation, f.workspace);
  assert.equal(Object.isFrozen(handoff), true);
  assert.throws(() => handoff.successor(), { reason: "offline-maintenance-unissued" });
  operation.release();
  assert.equal(isOfflineMaintenanceOperationActive(operation), false);
  assert.throws(() => operation.assertHeld(), { reason: "offline-maintenance-unissued" });
  const successor = handoff.successor();
  assert.notEqual(successor, operation);
  assert.notEqual(successor.operationId, operation.operationId);
  assert.equal(handoff.successor(), successor);
  assert.equal(offlineMaintenanceWorkspace(successor), f.workspace);
  assert.throws(() => f.lock.beginOfflineMaintenance(f.workspace), { reason: "offline-maintenance-busy" });
  assert.throws(() => f.lock.assertRuntimeAvailable(), { reason: "offline-maintenance-busy" });
  assert.throws(() => f.lock.assertAdmissionOperation(undefined, f.workspace), { reason: "offline-maintenance-unissued" });
  assert.throws(() => f.lock.assertAdmissionOperation(operation, f.workspace), { reason: "offline-maintenance-unissued" });
  f.lock.assertAdmissionOperation(successor, f.workspace);
  successor.consume();
  assert.throws(() => handoff.successor(), { reason: "offline-maintenance-already-consumed" });
  let drained = false;
  const closing = f.lock.close().then(() => { drained = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  assert.equal(f.closes(), 0);
  successor.release();
  await closing;
  assert.equal(drained, true);
  assert.equal(f.closes(), 1);
});

it("finishes the slot without a successor when close starts before the source release", async () => {
  const f = await heldLock();
  const operation = f.lock.beginOfflineMaintenance(f.workspace);
  const handoff = f.lock.handOffOfflineMaintenance(operation, f.workspace);
  const closing = f.lock.close();
  assert.throws(() => f.lock.beginOfflineMaintenance(f.workspace), /runtime-lifetime-closing/u);
  operation.release();
  assert.equal(isOfflineMaintenanceOperationActive(operation), false);
  assert.throws(() => handoff.successor(), { reason: "offline-maintenance-unissued" });
  handoff.cancel();
  await closing;
  assert.equal(f.closes(), 1);
  assert.throws(() => handoff.successor(), { reason: "offline-maintenance-unissued" });
});

it.each(["before", "after"] as const)("frees the slot exactly once when the handoff is cancelled %s the source release", async timing => {
  const f = await heldLock();
  const operation = f.lock.beginOfflineMaintenance(f.workspace);
  const handoff = f.lock.handOffOfflineMaintenance(operation, f.workspace);
  if (timing === "before") handoff.cancel();
  operation.release();
  const successor = timing === "after" ? handoff.successor() : undefined;
  handoff.cancel();
  handoff.cancel();
  if (successor !== undefined) assert.equal(isOfflineMaintenanceOperationActive(successor), false);
  assert.throws(() => handoff.successor(), { reason: "offline-maintenance-unissued" });
  const next = f.lock.beginOfflineMaintenance(f.workspace);
  assert.notEqual(next, operation);
  assert.notEqual(next, successor);
  next.release();
  await f.lock.close();
  assert.equal(f.closes(), 1);
});

it("refuses a second handoff on one slot and a handoff of the released source", async () => {
  const f = await heldLock();
  const operation = f.lock.beginOfflineMaintenance(f.workspace);
  const handoff = f.lock.handOffOfflineMaintenance(operation, f.workspace);
  assert.throws(() => f.lock.handOffOfflineMaintenance(operation, f.workspace), { reason: "offline-maintenance-busy" });
  operation.release();
  assert.throws(() => f.lock.handOffOfflineMaintenance(operation, f.workspace), { reason: "offline-maintenance-unissued" });
  const successor = handoff.successor();
  handoff.cancel();
  assert.equal(isOfflineMaintenanceOperationActive(successor), false);
  await f.lock.close();
  assert.equal(f.closes(), 1);
});

it("refuses to hand off an inspection wrapper and finishes its slot on release", async () => {
  const f = await heldLock();
  const inspection = f.lock.beginWorkspaceInspection(f.workspace);
  assert.throws(() => f.lock.handOffOfflineMaintenance(inspection, f.workspace), { reason: "offline-maintenance-unissued" });
  inspection.release();
  await f.lock.close();
  assert.equal(f.closes(), 1);
});

it.each(["before", "after"] as const)("keeps the handoff held when the source closure is lost %s the source release", async timing => {
  const f = await heldLock(), failure = new AuthoritySourceClosureUnprovedError([new Error(`source lost ${timing} handoff release`)]);
  const operation = f.lock.beginOfflineMaintenance(f.workspace);
  const handoff = f.lock.handOffOfflineMaintenance(operation, f.workspace);
  if (timing === "after") operation.release();
  const successor = timing === "after" ? handoff.successor() : undefined;
  f.lock.retainSourceClosure(failure);
  if (timing === "before") {
    assert.throws(() => operation.release(), error => error === failure);
    assert.throws(() => handoff.successor(), { reason: "offline-maintenance-unissued" });
    handoff.cancel();
  } else {
    assert.throws(() => handoff.successor(), error => error === failure);
    assert.throws(() => handoff.cancel(), error => error === failure);
  }
  const held = successor ?? operation;
  assert.equal(isOfflineMaintenanceOperationActive(held), true);
  assert.throws(() => f.lock.handOffOfflineMaintenance(held, f.workspace), error => error === failure);
  await assert.rejects(f.lock.close(), error => error === failure);
  f.lock.assertHeld();
  assert.equal(f.closes(), 0);
});

it.each(["child", "maintenance"] as const)("retires the root synchronously after %s drainage and before listener close", async drain => {
  const f = await heldLock();
  let retirements = 0;
  f.lock.onBeforeListenerClose(() => {
    f.lock.assertHeld();
    assert.equal(f.closes(), 0);
    retirements++;
  });
  let finish: () => void;
  if (drain === "child") {
    const child = new ChildProcess();
    Object.defineProperty(child, "connected", { value: true });
    Object.defineProperty(child, "send", { value: (_message: unknown, _handle: unknown, sent: (error: null) => void) => sent(null) });
    await f.lock.share(child);
    finish = () => { child.emit("close", 0, null); };
    child.emit("exit", 0, null);
    child.emit("disconnect");
  } else {
    const operation = f.lock.beginOfflineMaintenance(f.workspace);
    finish = () => operation.release();
  }
  const closing = f.lock.close();
  await Promise.resolve();
  assert.equal(retirements, 0);
  assert.equal(f.closes(), 0);
  finish();
  await closing;
  await f.lock.close();
  assert.equal(retirements, 1);
  assert.equal(f.closes(), 1);
});

it.each(["before", "during", "after"] as const)("preserves source failure %s release without repeating root retirement", async timing => {
  const f = await heldLock();
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic source closure")]);
  let retirements = 0;
  f.lock.onBeforeListenerClose(() => {
    f.lock.assertHeld();
    retirements++;
    if (timing === "after") f.lock.retainSourceClosure(failure);
  });
  const operation = timing === "during" ? f.lock.beginOfflineMaintenance(f.workspace) : undefined;
  if (timing === "before") f.lock.retainSourceClosure(failure);
  const closing = f.lock.close();
  if (operation !== undefined) {
    f.lock.retainSourceClosure(failure);
    assert.throws(() => operation.release(), error => error === failure);
  }
  await assert.rejects(closing, error => error === failure);
  await assert.rejects(f.lock.close(), error => error === failure);
  assert.equal(retirements, timing === "after" ? 1 : 0);
  assert.equal(f.closes(), timing === "after" ? 1 : 0);
  if (timing !== "after") f.lock.assertHeld();
});

it("propagates a listener close error after one held retirement without repeating it", async () => {
  const f = await heldLock();
  const server: unknown = vi.mocked(createServer).mock.results.at(-1)?.value;
  assert.ok(server instanceof Server);
  const failure = new Error("synthetic listener close error");
  const close = vi.spyOn(server, "close").mockImplementation(callback => {
    queueMicrotask(() => callback?.(failure));
    return server;
  });
  let retirements = 0;
  f.lock.onBeforeListenerClose(() => {
    f.lock.assertHeld();
    retirements++;
    assert.equal(close.mock.calls.length, 0);
  });
  await assert.rejects(f.lock.close(), error => error === failure);
  await assert.rejects(f.lock.close(), error => error === failure);
  f.lock.assertHeld();
  assert.equal(retirements, 1);
  assert.equal(close.mock.calls.length, 1);
});

it.each(["close", "abandon"] as const)("retains listener custody when stop marker retirement cannot prove descriptor closure during %s", async mode => {
  const fixture = await heldLock();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "synthetic-stop-retirement-")));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const control = join(workspace, ".tracker", "control");
  mkdirSync(control, { recursive: true, mode: 0o700 });
  mkdirSync(join(workspace, rebuildRuntimeIsolation.stateRoot), { recursive: true, mode: 0o700 });
  writeFileSync(join(control, "installation.json"), "{}", { mode: 0o600 });
  const report = vi.fn();
  const retire = noteWorkspaceStop(workspace, report);
  assert.ok(retire);
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic descriptor close")]);
  using flush = vi.spyOn(privatePaths, "fsyncPath").mockImplementation(() => { throw failure; });
  fixture.lock.onBeforeListenerClose(retire);
  const child = new ChildProcess();
  if (mode === "abandon") {
    Object.defineProperty(child, "connected", { value: true });
    Object.defineProperty(child, "send", { value: (_message: unknown, _handle: unknown, sent: (error: null) => void) => sent(null) });
    await fixture.lock.share(child);
  }
  const drainFailure = new Error("synthetic worker close");
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(mode === "close" ? fixture.lock.close() : fixture.lock.abandonUnexitedChildren(drainFailure), error => error === failure);
    fixture.lock.assertHeld();
  }
  assert.equal(fixture.closes(), 0);
  assert.equal(flush.mock.calls.length, 1);
  assert.equal(report.mock.calls.length, 0);
  if (mode === "abandon") child.emit("close", 0, null);
});
