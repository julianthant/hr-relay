import assert from "node:assert/strict";
import { ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { it, vi } from "vitest";
import { createProfileSettingsProcesses } from "../../../../../src/backend/app/composition/dashboard/profile-settings-processes.js";
import { deriveSettingsPatchFingerprint, SETTINGS_SCHEMA_HASH } from "../../../../../src/models/config/settings.js";
import { SettingsCommandRequestSchema, type CommandResult } from "../../../../../src/rules/commands/commands.js";

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), fork: vi.fn(),
}));

function command() {
  const patch = { "concurrency.defaultWorkers": { set: 3 } };
  return SettingsCommandRequestSchema.parse({
    commandId: randomUUID(), requestedAt: "2026-10-01T12:00:00.000Z", requestedBy: "local-operator", source: "settings-surface",
    family: "settings", type: "apply-settings", target: { expectedRevision: 1 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  });
}

function scriptedChild() {
  const child = new ChildProcess();
  let connected = true;
  Object.defineProperty(child, "connected", { get: () => connected });
  const send = vi.fn<(_message: unknown) => boolean>(() => true);
  child.send = send;
  return { child, send, closeChild(code: number) { connected = false; child.emit("close", code, null); } };
}

function fixture() {
  const child = scriptedChild();
  vi.mocked(fork).mockReset().mockReturnValue(child.child);
  let profileOpen = true;
  const settings = createProfileSettingsProcesses({
    admission: { profileBinding: { installationId: randomUUID(), profileId: randomUUID() } },
    lifetime: { port: 12345, share: async () => undefined, observeOwnedChildClosure() {}, assertOwnedChildClosed() {} },
    profileEpoch: 1,
    hostFacts: { primaryDisplay: null },
    assertCurrent: () => { if (!profileOpen) throw new Error("profile-session-stale"); },
  });
  return { ...child, settings,
    beginClosurePreparation() { profileOpen = false; },
  };
}

it("keeps an active settings save alive and waits for an idle stop before the next save", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture(), next = scriptedChild();
  const respond = (child: ReturnType<typeof scriptedChild>, request: ReturnType<typeof command>) => {
    const message = child.send.mock.calls.at(-1)?.[0];
    assert.ok(message && typeof message === "object" && "id" in message);
    child.child.emit("message", { kind: "command", id: message.id, committed: true, result: {
      state: "applied", commandId: request.commandId, affectedTargets: [{ family: "settings", revision: 2 }],
      restartRequired: false, settingsRevision: 2, settingsFingerprint: "a".repeat(64),
    } });
  };
  try {
    assert.equal(vi.mocked(fork).mock.calls.length, 0);
    const first = command(), settled = Promise.withResolvers<CommandResult>();
    const deadline = assert.rejects(f.settings.execute(first, settled.resolve), /settings-save-reply-unsettled/);
    await setImmediate();
    f.child.emit("message", { kind: "ready" });
    await setImmediate();
    await vi.advanceTimersByTimeAsync(300_000);
    await deadline;
    assert.equal(f.send.mock.calls.length, 1);
    respond(f, first);
    assert.equal((await settled.promise).state, "applied");
    await vi.advanceTimersByTimeAsync(299_999);
    assert.equal(f.send.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(f.send.mock.calls.at(-1)?.[0], { kind: "stop" });

    vi.mocked(fork).mockReturnValue(next.child);
    const second = command(), resultAfterIdle = f.settings.execute(second);
    await setImmediate();
    assert.equal(vi.mocked(fork).mock.calls.length, 1);
    f.closeChild(0);
    await setImmediate();
    assert.equal(vi.mocked(fork).mock.calls.length, 2);
    next.child.emit("message", { kind: "ready" });
    await setImmediate();
    respond(next, second);
    assert.equal((await resultAfterIdle).state, "applied");
    const closed = f.settings.closeCommands();
    next.closeChild(0);
    await closed;
  } finally { vi.useRealTimers(); }
});

it("drains one admitted save and leaves a queued save unsent when the profile starts closing", async () => {
  const f = fixture();
  const first = command(), second = command();
  const firstResult = f.settings.execute(first), secondResult = f.settings.execute(second);
  void secondResult.catch(() => {});
  await setImmediate();
  f.child.emit("message", { kind: "ready" });
  await setImmediate();
  const calls = f.send.mock.calls;
  assert.equal(calls.length, 1);
  const request = calls[0]?.[0];
  assert.ok(request && typeof request === "object" && "id" in request);
  assert.deepEqual(request, { kind: "apply", id: request.id, command: first, hostFacts: { primaryDisplay: null } });

  f.beginClosurePreparation();
  const closing = f.settings.closeCommands();
  const result = { state: "applied", commandId: first.commandId, affectedTargets: [{ family: "settings", revision: 2 }],
    restartRequired: false, settingsRevision: 2, settingsFingerprint: "a".repeat(64) };
  f.child.emit("message", { kind: "command", id: request.id, result, committed: true });
  assert.deepEqual(await firstResult, result);
  await assert.rejects(secondResult, /profile-settings-worker-unavailable/);
  assert.deepEqual(calls.slice(1).map(([message]) => message), [{ kind: "stop" }]);
  f.closeChild(0);
  await closing;
});

it("admits no save waiting for worker startup once the profile starts closing", async () => {
  const f = fixture();
  const result = f.settings.execute(command());
  await setImmediate();
  f.beginClosurePreparation();
  f.child.emit("message", { kind: "ready" });
  await assert.rejects(result, /profile-session-stale/);
  assert.equal(f.send.mock.calls.length, 0);
  const closing = f.settings.closeCommands();
  await setImmediate();
  assert.deepEqual(f.send.mock.calls.map(([message]) => message), [{ kind: "stop" }]);
  f.closeChild(0);
  await closing;
});

it("bounds a missing save reply while keeping the queue behind its late settlement", async () => {
  const f = fixture();
  const kill = vi.spyOn(f.child, "kill");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = command(), second = command();
    const onSettled = vi.fn();
    const outcome = f.settings.execute(first, onSettled).then(result => result.state, (error: unknown) => String(error));
    const observed = vi.fn();
    void outcome.then(observed);
    await setImmediate();
    f.child.emit("message", { kind: "ready" });
    await setImmediate();
    const [firstRequest] = f.send.mock.calls[0] ?? [];
    assert.ok(firstRequest && typeof firstRequest === "object" && "id" in firstRequest);
    assert.deepEqual(firstRequest, { kind: "apply", id: firstRequest.id, command: first, hostFacts: { primaryDisplay: null } });
    assert.equal(f.send.mock.calls.length, 1);

    await vi.advanceTimersByTimeAsync(9_999);
    assert.equal(observed.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(observed.mock.calls, [["Error: settings-save-reply-unsettled"]]);

    const secondResult = f.settings.execute(second);
    await vi.advanceTimersByTimeAsync(10_000);
    assert.equal(f.send.mock.calls.length, 1);
    assert.equal(kill.mock.calls.length, 0);
    assert.equal(onSettled.mock.calls.length, 0);
    const result = { state: "applied", commandId: first.commandId, affectedTargets: [{ family: "settings", revision: 2 }],
      restartRequired: false, settingsRevision: 2, settingsFingerprint: "a".repeat(64) };
    f.child.emit("message", { kind: "command", id: firstRequest.id, result, committed: true });
    await setImmediate();
    assert.deepEqual(onSettled.mock.calls, [[result]]);
    const [secondRequest] = f.send.mock.calls[1] ?? [];
    assert.ok(secondRequest && typeof secondRequest === "object" && "id" in secondRequest);
    assert.deepEqual(secondRequest, { kind: "apply", id: secondRequest.id, command: second, hostFacts: { primaryDisplay: null } });
    assert.equal(f.send.mock.calls.length, 2);
    assert.equal(vi.mocked(fork).mock.calls.length, 1);
    assert.equal(kill.mock.calls.length, 0);
    const next = { state: "conflict", commandId: second.commandId, currentVersion: 2, message: "Settings revision changed" };
    f.child.emit("message", { kind: "command", id: secondRequest.id, result: next, committed: false });
    assert.deepEqual(await secondResult, next);
  } finally {
    f.closeChild(0);
    vi.useRealTimers();
  }
});

it("waits for the command worker to install its stop handler when shutdown starts during startup", async () => {
  const f = fixture();
  const starting = assert.rejects(f.settings.execute(command()), /profile-settings-worker-unavailable/);
  await setImmediate();
  assert.equal(vi.mocked(fork).mock.calls.length, 1);
  const closing = f.settings.closeCommands();
  const queued = assert.rejects(f.settings.execute(command()), /profile-settings-worker-unavailable/);
  try {
    assert.equal(f.send.mock.calls.length, 0);
    f.child.emit("message", { kind: "ready" });
    await Promise.all([starting, queued]);
    assert.deepEqual(f.send.mock.calls.map(([message]) => message), [{ kind: "stop" }]);
  } finally {
    f.closeChild(0);
    await Promise.all([closing, starting, queued]);
  }
});

it("reports unproved closure when a closing command worker exits before ready", async () => {
  const f = fixture();
  const starting = assert.rejects(f.settings.execute(command()), /profile-settings-worker-unavailable/);
  await setImmediate();
  const closing = assert.rejects(f.settings.closeCommands(), /settings-command-worker-close-unproved/);
  f.closeChild(1);
  await Promise.all([starting, closing]);
  assert.equal(f.send.mock.calls.length, 0);
});

it("retains abnormal command worker exit as unproved closure when shutdown starts later", async () => {
  const f = fixture();
  const result = f.settings.execute(command());
  await setImmediate();
  f.child.emit("message", { kind: "ready" });
  await setImmediate();
  assert.equal(f.send.mock.calls.length, 1);
  f.closeChild(1);
  await assert.rejects(result, /profile-settings-worker-unavailable/);
  await assert.rejects(f.settings.execute(command()), /profile-settings-worker-unavailable/);
  assert.equal(vi.mocked(fork).mock.calls.length, 1);
  f.beginClosurePreparation();
  await assert.rejects(f.settings.closeCommands(), /settings-command-worker-close-unproved/);
});
