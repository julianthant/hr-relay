import assert from "node:assert/strict";
import { resolve } from "node:path";
import { afterEach,it,vi } from "vitest";
import { runSecureEnvironmentBootstrap } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { AutomaticPersonRepairRefusedError, RegisteredPersonUpgradeRefusedError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { prepareApplicationDataWorkspace } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { probePrimaryDisplayAsync } from "../../../../src/backend/app/host/primary-display.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../../../../src/models/config/host-display.js";

vi.mock("../../../../src/backend/app/composition/startup-person-stores.js", { spy: true });
vi.mock("../../../../src/backend/app/host/primary-display.js", { spy: true });
afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("plans layout with the published dashboard host display and a canonical source workspace", async () => {
  vi.stubEnv(HOST_PRIMARY_DISPLAY_ENV, undefined);
  vi.mocked(probePrimaryDisplayAsync).mockResolvedValue({ state: "detected", screenWidth: 1512, screenHeight: 982, source: "system_profiler" });
  const stopped = new Error("fixture-layout-stop"), lifetime = await RuntimeLifetimeLock.acquire(0);
  vi.mocked(prepareApplicationDataWorkspace).mockImplementation(async (source, _target, lock, { hostFacts: facts }) => {
    assert.equal(source, resolve(source)); assert.equal(lock, lifetime); lock.assertHeld();
    assert.deepEqual(facts.primaryDisplay, { screenWidth: 1512, screenHeight: 982 });
    throw stopped;
  });
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "dashboard"], { acquireLifetimeLock: async () => lifetime }),
      error => error instanceof Error && error.cause === stopped);
    assert.equal(vi.mocked(prepareApplicationDataWorkspace).mock.calls.length, 1);
    assert.equal(vi.mocked(probePrimaryDisplayAsync).mock.calls.length, 1);
  } finally { await lifetime.close(); }
});

it.each([
  new RegisteredPersonUpgradeRefusedError(new Error("fixture-upgrade-refused")),
  new AutomaticPersonRepairRefusedError(new Error("fixture-repair-refused")),
])("retains $code through first-launch layout preparation", async stopped => {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  vi.mocked(prepareApplicationDataWorkspace).mockRejectedValue(stopped);
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "dashboard"], { acquireLifetimeLock: async () => lifetime }), error => error === stopped);
    assert.equal(vi.mocked(prepareApplicationDataWorkspace).mock.calls.length, 1);
  } finally { await lifetime.close(); }
});

it("starts the dashboard host display probe before admission and plans layout with its result", async () => {
  vi.stubEnv(HOST_PRIMARY_DISPLAY_ENV, undefined);
  const probe = Promise.withResolvers<Awaited<ReturnType<typeof probePrimaryDisplayAsync>>>();
  vi.mocked(probePrimaryDisplayAsync).mockReturnValue(probe.promise);
  const stopped = new Error("fixture-layout-stop"), lifetime = await RuntimeLifetimeLock.acquire(0);
  let probedBeforeAdmission = false;
  vi.mocked(prepareApplicationDataWorkspace).mockImplementation(async (_source, _target, _lock, { hostFacts: facts }) => {
    assert.deepEqual(facts.primaryDisplay, { screenWidth: 2560, screenHeight: 1440 });
    throw stopped;
  });
  try {
    const started = runSecureEnvironmentBootstrap(["cli", "dashboard"], { acquireLifetimeLock: async () => {
      probedBeforeAdmission = vi.mocked(probePrimaryDisplayAsync).mock.calls.length === 1;
      return lifetime;
    } });
    probe.resolve({ state: "detected", screenWidth: 2560, screenHeight: 1440, source: "system_profiler" });
    await assert.rejects(started, error => error instanceof Error && error.cause === stopped);
    assert.equal(probedBeforeAdmission, true);
    assert.equal(vi.mocked(probePrimaryDisplayAsync).mock.calls.length, 1);
  } finally { await lifetime.close(); }
});

it("refuses first-launch layout with the host display probe's own failure", async () => {
  vi.stubEnv(HOST_PRIMARY_DISPLAY_ENV, undefined);
  const failure = new Error("fixture-display-ambiguous");
  vi.mocked(probePrimaryDisplayAsync).mockRejectedValue(failure);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "dashboard"], { acquireLifetimeLock: async () => lifetime }),
      error => error instanceof Error && error.cause === failure);
    assert.equal(vi.mocked(prepareApplicationDataWorkspace).mock.calls.length, 0);
  } finally { await lifetime.close(); }
});
