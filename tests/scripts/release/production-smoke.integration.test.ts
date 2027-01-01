import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { probeProductionDashboard } from "../../../scripts/release/production-smoke.js";
import { checkPersonLookupCanaryUnderReleaseLock } from "../../../scripts/release/lookup-canary.js";
import * as isolation from "../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import * as processClosure from "../../../src/backend/storage/maintenance/process-closure.js";
import { cliFixture, configFixture } from "../../backend/app/registries/registry-data-fixture.js";
import { installCheckout } from "../../support/fixtures/release/production.js";
import { stoppedLoginStore } from "../../support/fixtures/storage/stopped-login.js";
import { BOUND_FIXTURE_SIGN_IN } from "../../support/helpers/admission-fixture.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";
import { runtimeLifetimeLock } from "../../support/helpers/backend/runtime-lifetime.js";

afterEach(() => {
  vi.restoreAllMocks();
  cliFixture.removeCliRoots();
});

async function releaseFixture() {
  const world = await createProfileSessionWorld();
  const workspace = world.machine.readInstallationContext()?.workspace;
  const previous = world.machine.lifetime;
  assert.ok(workspace && previous instanceof RuntimeLifetimeLock);
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const session = world.open();
  try {
    await world.signUp(session, { ...BOUND_FIXTURE_SIGN_IN, firstName: "Test", lastName: "Person", createdAt: cliFixture.NOW });
  } finally {
    await session.close();
    world.machine.release();
  }
  const store = stoppedLoginStore(world.machineRoot, workspace);
  assert.throws(() => acquireEntrypointAdmission(workspace, "shared", previous), /profile-control-upgrade-required/u);
  await previous.close();
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  const lock = await runtimeLifetimeLock();
  const open = () => acquireEntrypointAdmission(workspace, "shared", lock);
  const proof = "a".repeat(64);
  const checkout = installCheckout(cliFixture.checkout(), `passed ${proof}\n`);
  const target = { tag: "v2026.11.30", commit: "b".repeat(40) };
  const checkLookupSubject = vi.fn(() => checkPersonLookupCanaryUnderReleaseLock(lock, checkout));
  const waitForReady = vi.fn(async () => {
    lock.assertHeld();
    await lock.close();
    return { pid: "4321", proof };
  });
  const stop = vi.fn(() => Promise.resolve());
  const run = () => probeProductionDashboard({
    checkout, target, checkLookupSubject, waitForReady, stop, assertListener: vi.fn(),
    origin: "http://127.0.0.1:3938", git: (...args) => args.includes("--abbrev-ref") ? "HEAD" : target.commit,
  }, vi.fn());
  const approve = () => configFixture.writePrivate(checkout, configFixture.localDocument({
    personLookupCanaryEid: configFixture.configuredInputs.personLookupCanaryEid,
  }));
  return { store, open, run, approve, stop, waitForReady, checkLookupSubject, invocation: join(checkout, "invocation") };
}

it("converts stopped marker 10 before shared release admission and blocks startup until canary approval", async () => {
  const f = await releaseFixture();
  using census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
  await expect(f.run()).rejects.toThrow("Person Lookup test-data check");
  await expect(f.checkLookupSubject.mock.results[0].value).resolves.toMatchObject({ exitCode: 1 });
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.waitForReady).not.toHaveBeenCalled();
  expect(existsSync(f.invocation)).toBe(false);
  const shared = f.open();
  try { assert.deepEqual(shared.readProfileRegistry(), f.store.current); }
  finally { shared.release(); }
  const converted = readFileSync(f.store.marker);
  assert.deepEqual(JSON.parse(converted.toString()), { schemaVersion: 11 });
  expect(census).toHaveBeenCalled();
  f.approve();
  await f.run();
  expect(f.waitForReady).toHaveBeenCalledOnce();
  expect(existsSync(f.invocation)).toBe(true);
  assert.deepEqual(readFileSync(f.store.marker), converted);
});

it("refuses damaged stopped evidence and resumes release only after the witness is restored", async () => {
  const f = await releaseFixture();
  using census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
  f.approve();
  const witness = readFileSync(f.store.witness), marker = readFileSync(f.store.marker);
  writeFileSync(f.store.witness, "{}");
  await expect(f.run()).rejects.toThrow("Person Lookup test-data check");
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.waitForReady).not.toHaveBeenCalled();
  expect(existsSync(f.invocation)).toBe(false);
  assert.deepEqual(readFileSync(f.store.marker), marker);
  writeFileSync(f.store.witness, witness);
  await f.run();
  expect(census).toHaveBeenCalled();
  expect(f.waitForReady).toHaveBeenCalledOnce();
  expect(existsSync(f.invocation)).toBe(true);
});
