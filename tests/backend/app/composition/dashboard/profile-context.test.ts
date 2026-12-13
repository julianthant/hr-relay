import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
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

it.each([true, false])("checks sign-in against the branch ports (matching %s)", async matching => {
  const lifetimeLock = await acquireRuntimeLifetimeLock(0);
  branch.workspace = mkdtempSync(join(realpathSync(tmpdir()), "branch-copy-"));
  try {
    branch.binding.lockPort = lifetimeLock.port;
    const stateRoot = join(branch.workspace, rebuildRuntimeIsolation.stateRoot), artifactRoot = join(stateRoot, "artifacts");
    mkdirSync(artifactRoot, { recursive: true });
    machine.current = { stateRoot, artifactRoot, lifetime: lifetimeLock, readInstallationContext: () => ({ workspace: branch.workspace }) };
    const open = () => applicationEnvironment({
      lifetimeLock, env: {},
      isolation: { ...rebuildRuntimeIsolation, ...branch.binding, backendPort: matching ? 18000 : 18004 },
      copySignin: { profile: "development", credentials: () => { throw new Error("unexpected credentials"); }, phone() {} },
    });
    if (matching) expect(open().installation.workspace).toBe(branch.workspace);
    else expect(open).toThrow("copy-signin-target-refused");
  } finally {
    await lifetimeLock.close();
    rmSync(branch.workspace, { recursive: true, force: true });
  }
});
