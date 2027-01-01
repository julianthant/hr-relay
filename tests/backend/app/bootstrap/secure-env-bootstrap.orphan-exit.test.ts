import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { dashboardStopCauses, fileSystemCodes } from "../../../../src/backend/app/bootstrap/process-crash.js";
import { runSecureEnvironmentBootstrap, WORKER_ORPHAN_EXIT_MS } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { WorkerPoolError } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import { STORE_WITNESS_REASONS } from "../../../../src/backend/storage/admission/store-witness-reasons.js";
import { StoreWitnessRefused } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { AuthorityWriterBusyError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { causeTokens } from "../../../../src/backend/storage/sqlite/witness-write-worker.js";

const originalArgv = [...process.argv];
afterEach(() => { vi.useRealTimers(); process.argv.splice(0, process.argv.length, ...originalArgv); });

it("stops an orphaned worker's run on parent disconnect and exits it after WORKER_ORPHAN_EXIT_MS", async () => {
  vi.useFakeTimers();
  let disconnect: (() => void) | undefined, signal: AbortSignal | undefined;
  const exits: number[] = [];
  void runSecureEnvironmentBootstrap(["cli", "worker"], {
    installCrashHandlers: () => undefined,
    receiveLifetimeLock: async (port, onDisconnect) => {
      assert.equal(port, rebuildRuntimeIsolation.lockPort);
      disconnect = onDisconnect;
      return {} as WorkerRuntimeLifetimeLock;
    },
    acquireAdmission: () => ({ release: () => undefined }) as unknown as RuntimeAdmission,
    assertEnvironment: () => undefined,
    runCli: async (_admission, _accept, lifetime) => { signal = lifetime.parentSignal; await new Promise(() => undefined); },
    exit: (code): never => { exits.push(code); return undefined as never; },
  });
  await vi.advanceTimersByTimeAsync(0);
  assert.ok(disconnect !== undefined && signal !== undefined);
  assert.equal(signal.aborted, false);
  disconnect();
  assert.equal(signal.aborted, true);
  assert.match(String((signal.reason as Error).message), /runtime-parent-disconnected/u);
  await vi.advanceTimersByTimeAsync(WORKER_ORPHAN_EXIT_MS - 1);
  assert.deepEqual(exits, []);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(exits, [1]);
});

it.each(["WORKER_EXIT_UNOBSERVED", "WORKER_EXIT_SETTLEMENT_FAILED"] as const)("exits the root non-zero with its survivors after %s", async code => {
  const abandoned: unknown[] = [], exits: number[] = [];
  const failure = new AggregateError([new WorkerPoolError(code)], "shutdown failed");
  const lock = { assertHeld: () => undefined, close: async () => undefined,
    abandonUnexitedChildren: async (cause: unknown) => { abandoned.push(cause); return [4242]; } } as unknown as RuntimeLifetimeLock;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await runSecureEnvironmentBootstrap(["cli", "worker-pool-fixture"], {
      acquireLifetimeLock: async () => lock,
      acquireAdmission: () => ({ release: () => undefined }) as unknown as RuntimeAdmission,
      assertEnvironment: () => undefined,
      runCli: async () => { throw failure; },
      exit: (status): never => { exits.push(status); return undefined as never; },
    });
    assert.deepEqual(exits, [1]);
    assert.deepEqual(abandoned, [failure]);
    assert.ok(stderr.mock.calls.some(([line]) => String(line) === `${JSON.stringify({ code: "WORKER_EXIT_UNOBSERVED", survivors: [4242] })}\n`));
  } finally { stderr.mockRestore(); }
});

it("retains the root lock and admission on failed exit settlement when no child survives", async () => {
  const failure = new RuntimeCustodyUncertainError([new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED")]);
  const released = vi.fn();
  const closed = vi.fn(async () => undefined);
  const lock = { assertHeld: () => undefined, close: closed,
    abandonUnexitedChildren: async () => [] } as unknown as RuntimeLifetimeLock;

  await assert.rejects(runSecureEnvironmentBootstrap(["cli", "worker-pool-fixture"], {
    acquireLifetimeLock: async () => lock,
    acquireAdmission: () => ({ release: released }) as unknown as RuntimeAdmission,
    assertEnvironment: () => undefined,
    runCli: async () => { throw failure; },
    exit: () => assert.fail("no child holds the root listener"),
  }), error => error === failure);
  assert.equal(released.mock.calls.length, 0);
  assert.equal(closed.mock.calls.length, 0);
});

it("ends the dashboard process with a named shutdown refusal when its worker settlement failed", async () => {
  const failure = new RuntimeCustodyUncertainError([new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED")]);
  const close = vi.fn(async () => undefined);
  const lock = { assertHeld: () => undefined, onBeforeListenerClose: () => undefined, close, abandonUnexitedChildren: async () => [] } as unknown as RuntimeLifetimeLock;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const exit = vi.fn((_status: number): never => undefined as never);
  try {
    await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      installCrashHandlers: () => undefined,
      acquireLifetimeLock: async () => lock,
      acquireAdmission: () => ({ release: () => undefined }) as unknown as RuntimeAdmission,
      assertEnvironment: () => undefined, runCli: async () => { throw failure; }, exit,
    });
    assert.deepEqual(exit.mock.calls, [[1]]);
    assert.ok(stderr.mock.calls.some(([line]) => String(line).includes("RUNTIME_CUSTODY_UNCERTAIN")));
    assert.deepEqual(close.mock.calls, []);
  } finally { stderr.mockRestore(); }
});

it("names nested dashboard shutdown failures without exposing private error details", async () => {
  const first = Object.assign(new Error("private-record-tag: fixture"), {
    code: "PRIVATE_RECORD_TAG",
    stack: "Error: private-record-tag\n    at /private/synthetic/src/private-record-tag.ts:9:1\n    at /private/synthetic/src/backend/storage/source-closure.ts:47:1",
  });
  const second = new Error("second-private-record-tag");
  second.stack = "Error: second-private-record-tag\n    at /private/synthetic/src/backend/storage/sqlite/witness-write-client.ts:135:1";
  const timeout = new Error("witness-write-startup-timeout");
  delete timeout.stack;
  const failure = new RuntimeCustodyUncertainError([new RuntimeCustodyUncertainError([
    new RuntimeCustodyUncertainError([new AuthoritySourceClosureUnprovedError([first, second, timeout])]),
  ])]);
  const close = vi.fn(async () => undefined);
  const lock = { assertHeld: () => undefined, onBeforeListenerClose: () => undefined, close } as unknown as RuntimeLifetimeLock;
  using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const exit = vi.fn((_status: number): never => undefined as never);
  await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    installCrashHandlers: () => undefined,
    acquireLifetimeLock: async () => lock,
    acquireAdmission: () => ({ release: () => undefined }) as unknown as RuntimeAdmission,
    assertEnvironment: () => undefined, runCli: async () => { throw failure; }, exit,
  });
  assert.deepEqual(exit.mock.calls, [[1]]);
  assert.deepEqual(close.mock.calls, []);
  const line = String(stderr.mock.calls[0]?.[0]);
  assert.doesNotMatch(line, /private-record-tag|PRIVATE_RECORD_TAG|\/private\/synthetic/u);
  const printed = JSON.parse(line) as { code: string; causes: { origin: string }[] };
  assert.equal(printed.code, "RUNTIME_CUSTODY_UNCERTAIN");
  assert.deepEqual(printed.causes.map(cause => cause.origin), [
    "custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "src/backend/storage/source-closure.ts:47:1", "src/backend/storage/sqlite/witness-write-client.ts:135:1",
    "witness-write-startup-timeout",
  ]);
});

async function dashboardStopLine(failure: unknown) {
  const lock = { assertHeld: () => undefined, onBeforeListenerClose: () => undefined, close: async () => undefined } as unknown as RuntimeLifetimeLock;
  using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const exit = vi.fn((_status: number): never => undefined as never);
  await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    installCrashHandlers: () => undefined,
    acquireLifetimeLock: async () => lock,
    acquireAdmission: () => ({ release: () => undefined }) as unknown as RuntimeAdmission,
    assertEnvironment: () => undefined, runCli: async () => { throw failure; }, exit,
  });
  assert.deepEqual(exit.mock.calls, [[1]]);
  return JSON.parse(String(stderr.mock.calls[0]?.[0])) as { code: string; causes: { name: string; code: string; origin: string }[] };
}

const helperToken = (token: string, cause?: Error) => {
  const error = Object.assign(new Error(token, { cause }), { code: token.toUpperCase().replaceAll("-", "_") });
  delete error.stack;
  return error;
};

it.each([
  ["witness-write-exit-code-1", "authority-writer-busy"],
  ["witness-write-exit-code-134", "cause-enospc"],
  ["witness-write-exit-signal-sigabrt", "sqlite-errcode-10"],
])("names a helper exit %s together with its nested helper token %s", async (exit, token) => {
  const printed = await dashboardStopLine(new RuntimeCustodyUncertainError([helperToken(exit, helperToken(token))]));
  assert.deepEqual(printed.causes.slice(1), [exit, token].map(value =>
    ({ name: "Error", code: value.toUpperCase().replaceAll("-", "_"), origin: value })));
});

it("names every token the helper derives from its own errors", () => {
  const coded = [...fileSystemCodes, "ERR_INVALID_STATE", "ERR_IPC_CHANNEL_CLOSED", "ERR_SQLITE_ERROR"]
    .map(code => Object.assign(new Error("fixture"), { code }));
  const errors = [
    ...STORE_WITNESS_REASONS.map(reason => new StoreWitnessRefused(reason)), ...coded,
    Object.assign(new Error("fixture"), { code: "ERR_SQLITE_ERROR", errcode: 5 }), new AuthorityWriterBusyError({}),
    new Error("fixture"), new TypeError("fixture"), new RangeError("fixture"), new SyntaxError("fixture"), z.string().safeParse(1).error,
  ];
  const tokens = errors.flatMap(error => causeTokens(error));
  assert.deepEqual(tokens.map(token => dashboardStopCauses(helperToken(token))[0]?.origin), tokens);
});

it("keeps the store witness refusal raised inside the dashboard", () => {
  const [cause] = dashboardStopCauses(new StoreWitnessRefused("generation"));
  assert.deepEqual(cause, { name: "StoreWitnessRefused", code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED", origin: "stopped-store-witness-generation" });
});

it("keeps standard file system codes and custody class names", async () => {
  class WorkerSessionClosureUnprovedError extends Error {}
  const full = Object.assign(new Error("fixture"), { code: "ENOSPC" });
  const unproved = new WorkerSessionClosureUnprovedError("fixture");
  const printed = await dashboardStopLine(new RuntimeCustodyUncertainError([full, unproved]));
  assert.deepEqual(printed.causes.slice(1).map(({ name, code }) => ({ name, code })), [
    { name: "Error", code: "ENOSPC" },
    { name: "WorkerSessionClosureUnprovedError", code: "INTERNAL_FAILURE" },
  ]);
});

it("still prints the custody line and exits when a cause cannot be read", async () => {
  const unreadable = Object.defineProperty(new Error("fixture"), "stack", { get: () => { throw new Error("unreadable"); } });
  const printed = await dashboardStopLine(new RuntimeCustodyUncertainError([unreadable]));
  assert.equal(printed.code, "RUNTIME_CUSTODY_UNCERTAIN");
  assert.deepEqual(printed.causes, [{ name: "Error", code: "INTERNAL_FAILURE", origin: "cause-unavailable" }]);
});

it("prints a failed worker exit as the codes and class names of its nested causes only", async () => {
  const exits: number[] = [];
  const failure = new RuntimeCustodyUncertainError([new Error("nested-cause-message-text"), new WorkerPoolError("WORKER_EXITED")]);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await runSecureEnvironmentBootstrap(["cli", "worker"], {
      receiveLifetimeLock: async () => ({}) as WorkerRuntimeLifetimeLock,
      acquireAdmission: () => ({ release: () => undefined }) as unknown as RuntimeAdmission,
      assertEnvironment: () => undefined,
      runCli: async () => { throw failure; },
      exit: (status): never => { exits.push(status); return undefined as never; },
    });
    assert.deepEqual(exits, [1]);
    const lines = stderr.mock.calls.map(([line]) => String(line));
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0] ?? "", /nested-cause-message-text|\n\s+at /u);
    const printed = JSON.parse(lines[0] ?? "") as { code: string; causes: { name: string; code?: string }[] };
    assert.equal(printed.code, "WORKER_EXIT_FAILED");
    assert.equal(printed.causes[0]?.code, "RUNTIME_CUSTODY_UNCERTAIN");
    assert.ok(printed.causes.some(cause => cause.code === "WORKER_EXITED"), lines[0]);
    for (const cause of printed.causes) assert.deepEqual(Object.keys(cause).filter(key => key !== "name" && key !== "code"), []);
  } finally { stderr.mockRestore(); }
});

it.each(["unsafe-mode-evidence", "unsafe-invented-evidence", "unsafe-mode-invented", "/invented/private", "invented-private.bin"])(
  "omits unapproved inventory details from the shutdown line for %s", async detail => {
    class ProfileInventoryRefused extends Error {}
    const nested = Object.assign(new ProfileInventoryRefused("authority-writer-busy: invented-value"), {
      code: "UNSAFE_MODE_INVENTED", stack: "Error: invented-value\n    at /invented/private/invented-private.bin:1:2",
    });
    const refusal = Object.assign(new ProfileInventoryRefused(detail, { cause: nested }), {
      code: detail.toUpperCase().replaceAll("-", "_"),
      stack: "Error: invented-value\n    at /invented/private/invented-private.bin:1:2\n    at /invented/private/src/backend/storage/source-closure.ts:47:1",
    });
    const printed = await dashboardStopLine(new RuntimeCustodyUncertainError([refusal]));
    assert.deepEqual(printed.causes.slice(1), [
      { name: "Error", code: "INTERNAL_FAILURE", origin: "src/backend/storage/source-closure.ts:47:1" },
      { name: "Error", code: "INTERNAL_FAILURE", origin: "authority-writer-busy" },
    ]);
    assert.doesNotMatch(JSON.stringify(printed), /invented|unsafe-mode-evidence|UNSAFE_MODE_EVIDENCE/u);
  },
);

it("rejects an invented witness exit signal in both the message and code", async () => {
  const printed = await dashboardStopLine(new RuntimeCustodyUncertainError([helperToken("witness-write-exit-signal-siginvented")]));
  assert.deepEqual(printed.causes[1], { name: "Error", code: "INTERNAL_FAILURE", origin: "cause-unavailable" });
});
