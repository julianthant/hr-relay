import { expect, it, vi } from "vitest";
import { systemClock } from "../../../src/rules/time/clock.js";
import { useWindowsProfileTemplate } from "./windows-profile-template.js";

const fixture = vi.hoisted(() => ({
  start: [] as Array<() => Promise<void>>,
  finish: [] as Array<() => Promise<void>>,
  check: [] as Array<() => Promise<void>>,
  create: vi.fn(), remove: vi.fn(), release: vi.fn(), copy: vi.fn(),
}));

vi.mock("vitest", async original => ({
  ...await original<typeof import("vitest")>(),
  beforeAll: (hook: () => Promise<void>) => fixture.start.push(hook),
  afterEach: (hook: () => Promise<void>) => fixture.check.push(hook),
  afterAll: (hook: () => Promise<void>) => fixture.finish.push(hook),
}));
vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(),
  cpSync: fixture.copy, rmSync: fixture.remove, renameSync: vi.fn(), lstatSync: vi.fn(),
}));
vi.mock("../../../src/backend/storage/private-path.js", () => ({ createPrivateDirectory: fixture.create }));
vi.mock("../../../src/backend/storage/configuration/credential-safe-file.js", () => ({
  withOperationProof: (run: () => Promise<string>) => run(),
}));
vi.mock("./fixture-onboarding.js", () => ({ publishWindowsSeed: () => "profile" }));
vi.mock("./admission-fixture.js", () => ({
  createBoundProfileFixture: () => ({
    workspace: "seed", stateRoot: "state", closeController: vi.fn(),
    machine: {
      readProfileRegistry: () => ({ activeProfileId: "profile", profiles: [{
        profileId: "profile", lifecycle: "ready", credentialState: "saved", duoState: "ready",
        registration: { onboardingCompletion: true },
      }] }),
      machine: { readProfileOperations: () => [] },
    },
  }),
  registerBoundProfile: vi.fn(), unregisterBoundProfile: vi.fn(),
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({
  RuntimeLifetimeLock: { acquire: () => ({ close: vi.fn() }) },
}));
vi.mock("../../../src/backend/storage/admission/bootstrap-admission.js", () => ({
  acquireEntrypointAdmission: () => ({
    release: fixture.release,
    profiles: { admitProfile: () => ({ stateRoot: "state", release: vi.fn() }) },
  }),
}));

async function start() {
  vi.clearAllMocks();
  fixture.start.length = fixture.check.length = fixture.finish.length = 0;
  const profiles = useWindowsProfileTemplate(systemClock);
  for (const hook of fixture.start) await hook();
  return profiles;
}

it.each(["controller", "early controller", "removal"])("blocks queued and later copies after failed %s cleanup", async fault => {
  const profiles = await start();
  const copy = await profiles.openProfile();
  const queued = profiles.openProfile();
  const failure = new Error("synthetic cleanup failure");
  const operation = fault === "removal" ? fixture.remove : fixture.release;
  operation.mockImplementationOnce(() => { throw failure; });
  if (fault === "early controller") await expect(copy.closeController()).rejects.toBe(failure);
  await expect(copy[Symbol.asyncDispose]()).rejects.toBe(failure);
  await expect(queued).rejects.toThrow("windows-profile-cleanup-failed");
  await expect(profiles.openProfile()).rejects.toThrow("windows-profile-cleanup-failed");
  await expect(fixture.check[0]!()).rejects.toThrow("windows-profile-cleanup-failed");
  expect(fixture.create).toHaveBeenCalledTimes(1);
  expect(fixture.remove).toHaveBeenCalledTimes(1);
  await fixture.finish[0]!();
  expect(fixture.remove).toHaveBeenLastCalledWith("seed.ready", { recursive: true });
});

it("never removes an occupied workspace when exclusive creation fails", async () => {
  const profiles = await start();
  const occupied = new Error("occupied");
  fixture.create.mockImplementationOnce(() => { throw occupied; });
  await expect(profiles.openProfile()).rejects.toBe(occupied);
  expect(fixture.remove).not.toHaveBeenCalled();
  await expect(profiles.openProfile()).rejects.toThrow("windows-profile-cleanup-failed");
  await expect(fixture.check[0]!()).rejects.toThrow("windows-profile-cleanup-failed");
  expect(fixture.create).toHaveBeenCalledTimes(1);
  await fixture.finish[0]!();
  expect(fixture.remove).toHaveBeenCalledExactlyOnceWith("seed.ready", { recursive: true });
});

it("serializes simultaneous copies and permits reuse after verified removal", async () => {
  const profiles = await start();
  const first = profiles.openProfile();
  const second = profiles.openProfile();
  const copy = await first;
  expect(fixture.create).toHaveBeenCalledTimes(1);
  await copy[Symbol.asyncDispose]();
  const next = await second;
  expect(fixture.remove).toHaveBeenCalledExactlyOnceWith("seed", { recursive: true });
  expect(fixture.create).toHaveBeenCalledTimes(2);
  await next[Symbol.asyncDispose]();
  await fixture.check[0]!();
  await fixture.finish[0]!();
});
