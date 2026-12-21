import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { runSecureEnvironmentBootstrap } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import * as isolation from "../../../../src/backend/app/config/runtime-isolation.js";
import { composeStorageCommand } from "../../../../src/backend/transports/cli/storage-command.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import * as startup from "../../../../src/backend/app/bootstrap/startup-maintenance.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
import { storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";

vi.mock("node:net", async importOriginal => {
  const net = await importOriginal<typeof import("node:net")>();
  return { ...net, createServer: vi.fn() };
});
vi.mock("../../../../src/backend/transports/cli/storage-command.js", async importOriginal => {
  const composition = await importOriginal<typeof import("../../../../src/backend/transports/cli/storage-command.js")>();
  return { ...composition, composeStorageCommand: vi.fn() };
});
const originalArgv = [...process.argv];
const originalExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(composeStorageCommand).mockReset();
  process.argv.splice(0, process.argv.length, ...originalArgv);
  process.exitCode = originalExitCode;
});

async function fixture() {
  const server = new Server();
  let listening = false, closes = 0;
  Object.defineProperty(server, "listening", { get: () => listening });
  vi.spyOn(server, "listen").mockImplementation(() => {
    listening = true; queueMicrotask(() => server.emit("listening")); return server;
  });
  vi.spyOn(server, "address").mockReturnValue({ address: "127.0.0.1", family: "IPv4", port: 12345 });
  vi.spyOn(server, "close").mockImplementation(callback => {
    listening = false; closes++; queueMicrotask(() => callback?.()); return server;
  });
  vi.mocked(createServer).mockReturnValue(server);
  const lock = await RuntimeLifetimeLock.acquire(0), admission = RuntimeAdmission.issue.syntheticFixture(":memory:");
  return { lock, admission, closes: () => closes, async close() { admission.release(); await lock.close(); } };
}

function lockReleaseFailure() {
  const body = new Error("fixture malformed registry");
  const closure = new AuthoritySourceClosureUnprovedError([new Error("fixture descriptor close failed")]);
  return new AggregateError([body, closure], "operation and private lock release failed", { cause: closure });
}

it("retains the listener and exact aggregate when admission acquisition cannot prove source closure", async () => {
  const f = await fixture(), failure = lockReleaseFailure();
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "help"], {
      acquireLifetimeLock: async () => f.lock,
      acquireAdmission: mode => { assert.equal(mode, "shared"); throw failure; },
    }), error => error === failure);
    assert.equal(failure.errors[1], failure.cause);
    assert.equal(f.closes(), 0); f.lock.assertHeld();
  } finally { await f.close(); }
});

it("closes the listener after an ordinary admission acquisition refusal", async () => {
  const f = await fixture(), failure = new Error("fixture malformed registry");
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "help"], {
      acquireLifetimeLock: async () => f.lock, acquireAdmission: () => { throw failure; },
    }), error => error === failure);
    assert.equal(f.closes(), 1); assert.throws(() => f.lock.assertHeld());
  } finally { await f.close(); }
});

for (const failure of [new AuthoritySourceClosureUnprovedError([new Error("fixture close failed")]),
  new RuntimeCustodyUncertainError([new Error("fixture drain failed")])]) {
  it(`retains existing direct ${failure.name} acquisition refusal behavior`, async () => {
    const f = await fixture();
    try {
      await assert.rejects(runSecureEnvironmentBootstrap(["cli", "help"], {
        acquireLifetimeLock: async () => f.lock, acquireAdmission: () => { throw failure; },
      }), error => error === failure);
      assert.equal(f.closes(), 0); f.lock.assertHeld();
    } finally { await f.close(); }
  });
}

it.each([
  { name: "explicit apply", flags: ["--machine-control"] },
  { name: "explicit JSON apply", flags: ["--json", "--machine-control"] },
])("requests the expected stopped admission for $name", async ({ flags }) => {
  const f = await fixture(), failure = new Error("fixture stopped admission");
  const workspace = "/synthetic-workspace";
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  const acquire = vi.spyOn(RuntimeAdmission.issue, "convertStoppedMachineControl").mockRejectedValue(failure);
  const inspect = vi.spyOn(RuntimeAdmission.issue, "acquireStoppedMachineControlMaintenance");
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "storage", "upgrade", ...flags], {
      acquireLifetimeLock: async () => f.lock, acquireAdmission: () => { throw new Error("unexpected ordinary admission"); },
    }), error => error === failure);
    assert.deepEqual(acquire.mock.calls, [[workspace, f.lock, { convertPredecessor: true }]]);
    assert.equal(inspect.mock.calls.length, 0);
  } finally { await f.close(); }
});

it.each([
  { flags: ["--invalid"], reason: "--invalid" },
  { flags: ["--machine-control"], reason: "duplicate" },
  { flags: ["--plan", "--plan"], reason: "duplicate" },
  { flags: ["--json", "--json"], reason: "duplicate" },
])("rejects machine-control options $flags before custody or layout preparation", async ({ flags, reason }) => {
  const acquireLifetimeLock = vi.fn<() => Promise<RuntimeLifetimeLock>>().mockRejectedValue(new Error("unexpected lifetime"));
  const acquire = vi.spyOn(RuntimeAdmission.issue, "acquireStoppedMachineControlMaintenance");
  const convert = vi.spyOn(RuntimeAdmission.issue, "convertStoppedMachineControl");
  const prepareLayout = vi.spyOn(startup, "prepareLayout");
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runSecureEnvironmentBootstrap(["cli", "storage", "upgrade", "--machine-control", ...flags], { acquireLifetimeLock });
  assert.equal(process.exitCode, 2);
  assert.ok(String(output.mock.calls[0]?.[0]).includes(`unsupported storage upgrade argument: ${reason}`));
  assert.equal(acquireLifetimeLock.mock.calls.length, 0);
  assert.equal(acquire.mock.calls.length, 0);
  assert.equal(convert.mock.calls.length, 0);
  assert.equal(prepareLayout.mock.calls.length, 0);
});

it.each([10, 11])("inspects a cold empty marker %i installation without publishing or recovering", async marker => {
  const f = await fixture();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-control-inspection-")));
  try {
    const seed = RuntimeAdmission.issue.acquireMachine(workspace, "exclusive", f.lock);
    try {
      if (marker === 10) stoppedLoginStore(seed.stateRoot, workspace);
      else {
        const stage = join(seed.stateRoot, "machine", ".browser-roots.28aa6b1e-a189-44a3-9edb-45836f2df2ca.tmp");
        writeFileSync(stage, "synthetic interrupted browser publication stage", { mode: 0o600 });
      }
    } finally { seed.release(); }
    await f.lock.close();
    const cold = await fixture();
    try {
      const { composeStorageCommand: compose } = await vi.importActual<typeof import("../../../../src/backend/transports/cli/storage-command.js")>(
        "../../../../src/backend/transports/cli/storage-command.js");
      vi.mocked(composeStorageCommand).mockImplementation(compose);
      vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
      const acquire = vi.spyOn(RuntimeAdmission.issue, "acquireStoppedMachineControlMaintenance");
      const convert = vi.spyOn(RuntimeAdmission.issue, "convertStoppedMachineControl");
      const prepareLayout = vi.spyOn(startup, "prepareLayout").mockRejectedValue(new Error("unexpected layout preparation"));
      const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const before = storageTree(workspace), members = readdirSync(workspace, { recursive: true }).sort();
      const run = runSecureEnvironmentBootstrap(["cli", "storage", "upgrade", "--machine-control", "--plan", "--json"], {
        acquireLifetimeLock: async () => cold.lock,
        ...(marker === 10 ? { acquireAdmission: () => { throw new Error("unexpected ordinary admission"); } } : {}),
      });
      if (marker === 10) await assert.rejects(run, /profile-control-upgrade-inspection-unsupported/u);
      else {
        await run;
        assert.deepEqual(JSON.parse(String(output.mock.calls[0]?.[0])), { state: "current", runtimeAccess: "unchanged", profileCount: 0 });
      }
      assert.deepEqual(storageTree(workspace), before);
      assert.deepEqual(readdirSync(workspace, { recursive: true }).sort(), members);
      assert.equal(prepareLayout.mock.calls.length, 0);
      assert.deepEqual(acquire.mock.calls, [[workspace, cold.lock, { inspectOnly: true }]]);
      assert.equal(convert.mock.calls.length, 0);
      assert.equal(cold.closes(), 1);
    } finally { await cold.close(); }
  } finally {
    await f.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

for (const phase of ["ordinary", "maintenance"] as const) {
  for (const uncertain of [false, true]) {
    it(`${phase} bootstrap ${uncertain ? "retains" : "releases"} admission and listener for ${uncertain ? "nested closure uncertainty" : "ordinary refusal"}`, async () => {
      const f = await fixture(), failure = uncertain ? lockReleaseFailure() : new Error("fixture body refused");
      if (phase === "maintenance") {
        vi.spyOn(RuntimeAdmission.issue, "convertStoppedMachineControl").mockResolvedValue(f.admission);
        vi.mocked(composeStorageCommand).mockRejectedValue(failure);
      }
      try {
        await assert.rejects(runSecureEnvironmentBootstrap(phase === "maintenance"
          ? ["cli", "storage", "upgrade", "--machine-control"] : ["cli", "help"], {
          acquireLifetimeLock: async () => f.lock, acquireAdmission: () => f.admission,
          assertEnvironment: () => undefined, runCli: async () => { throw failure; },
        }), error => uncertain ? error instanceof AuthoritySourceClosureUnprovedError && error.errors[0] === failure : error === failure);
        assert.equal(f.closes(), uncertain ? 0 : 1);
        if (uncertain) { f.lock.assertHeld(); f.admission.assertLive(); }
        else { assert.throws(() => f.lock.assertHeld()); assert.throws(() => f.admission.assertLive(), /released admission/u); }
      } finally { await f.close(); }
    });
  }
}

it("preserves direct runtime custody identity even when its cause includes source closure uncertainty", async () => {
  const f = await fixture(), failure = new RuntimeCustodyUncertainError([lockReleaseFailure()]);
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "help"], {
      acquireLifetimeLock: async () => f.lock, acquireAdmission: () => f.admission,
      assertEnvironment: () => undefined, runCli: async () => { throw failure; },
    }), error => error === failure);
    assert.equal(f.closes(), 0); f.lock.assertHeld(); f.admission.assertLive();
  } finally { await f.close(); }
});
