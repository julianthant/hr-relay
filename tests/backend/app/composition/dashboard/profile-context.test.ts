import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applicationEnvironment } from "../../../../../src/backend/app/composition/dashboard/profile-context.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";

const branch = vi.hoisted(() => ({
  workspace: "", binding: { backendPort: 18000, frontendPort: 18003, lockPort: 18001 },
}));
const machine = vi.hoisted(() => ({ current: {} }));
vi.mock("../../../../../src/backend/storage/admission/admission-identity.js", () => ({
  requireRuntimeAdmission: () => machine.current,
}));
vi.mock("../../../../../src/backend/app/config/launch-workspace.js", async original => ({
  ...await original<typeof import("../../../../../src/backend/app/config/launch-workspace.js")>(), runtimeBranch: branch,
}));
vi.mock("../../../../../src/backend/app/config/runtime-isolation.js", () => ({
  copySigninFixtureWorkspace: () => undefined,
  rebuildRuntimeIsolation: { stateRoot: ".tracker/data", artifactRoot: ".tracker/data/artifacts",
    processLockRoot: ".tracker/data/locks", browserProfileRoot: ".tracker/data/browsers", browserSessionNamespace: "hrauto-rebuild" },
  runtimeProfile: "development", applicationDataWorkspace: () => branch.workspace,
}));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function openOnBranchPorts(backendPort: number): Promise<() => string> {
  const lifetimeLock = await acquireRuntimeLifetimeLock(0);
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "branch-copy-"));
  branch.workspace = workspace;
  cleanups.push(async () => {
    await lifetimeLock.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  branch.binding.lockPort = lifetimeLock.port;
  const stateRoot = join(branch.workspace, rebuildRuntimeIsolation.stateRoot), artifactRoot = join(stateRoot, "artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  machine.current = { stateRoot, artifactRoot, lifetime: lifetimeLock, readInstallationContext: () => ({ workspace: branch.workspace }) };
  return () => applicationEnvironment({
    lifetimeLock, env: {},
    isolation: { ...rebuildRuntimeIsolation, ...branch.binding, backendPort },
    copySignin: { profile: "development", credentials: () => { throw new Error("unexpected credentials"); }, phone() {} },
  }).installation.workspace;
}

it("accepts sign-in on the registered branch ports", async () => {
  const open = await openOnBranchPorts(18000);
  expect(open()).toBe(branch.workspace);
});

it("refuses sign-in on ports that disagree with the branch binding", async () => {
  const open = await openOnBranchPorts(18004);
  expect(open).toThrow("copy-signin-target-refused");
});
