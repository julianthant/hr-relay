import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordCheckoutBranch } from "../../../scripts/dev/checkout-profile.js";
import { gitInCheckout, initGitCheckout } from "../../support/helpers/checkout-git.js";
import { headlessChildEnvironment, withHeadlessCopySignin } from "../../../scripts/profiles/headless-copy-signin.js";
import { BRANCH_BINDING_ENV, RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { DASHBOARD_LAUNCH_NONCE_ENV } from "../../../src/models/dashboard/dashboard-frontend-owner.js";

const seams = vi.hoisted(() => ({
  release: vi.fn(), close: vi.fn(async () => undefined),
  readRegistry: vi.fn(), launchDashboard: vi.fn(), launchBrowser: vi.fn(),
  home: "",
}));

vi.mock(import("../../../scripts/profiles/copy-signin.js"), async importOriginal => ({
  ...await importOriginal(), assertCopySigninTarget: vi.fn(),
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({
  acquireRuntimeLifetimeLock: async () => ({ close: seams.close }),
}));
vi.mock("../../../src/backend/storage/admission/bootstrap-admission.js", () => ({
  acquireEntrypointAdmission: () => ({ readProfileRegistry: seams.readRegistry, release: seams.release }),
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual, spawn: seams.launchDashboard,
    execFileSync(command: string, args: readonly string[], options: import("node:child_process").ExecFileSyncOptions) {
      if (args.includes("--git-common-dir")) return join(seams.home, ".git");
      return actual.execFileSync(command, args, options);
    },
  };
});
vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, userInfo: () => ({ ...actual.userInfo(), homedir: seams.home || actual.userInfo().homedir }) };
});
vi.mock("../../../src/backend/runtime/browser/native-browser.js", () => ({ DEFAULT_BROWSER_LAUNCHER: { launch: seams.launchBrowser } }));

beforeEach(() => {
  seams.home = initGitCheckout("development");
  vi.stubEnv("LOCALAPPDATA", seams.home);
  mkdirSync(join(seams.home, "Projects"));
  const checkout = join(seams.home, "Projects", "hr-relay-dev");
  gitInCheckout(seams.home, ["worktree", "add", "--detach", checkout, "HEAD"]);
  recordCheckoutBranch(args => gitInCheckout(checkout, args), "development");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(seams.home, { recursive: true, force: true });
});

it("refuses a profile argument that differs from the headless checkout before enrollment", async () => {
  seams.readRegistry.mockClear();
  await expect(withHeadlessCopySignin(vi.fn(), {}, "staging")).rejects.toThrow("copy-signin-profile-mismatch");
  expect(seams.readRegistry).not.toHaveBeenCalled();
  expect(seams.launchDashboard).not.toHaveBeenCalled();
  expect(seams.launchBrowser).not.toHaveBeenCalled();
});

it.each([
  { profiles: [], activeProfileId: null },
  { profiles: [{ profileId: "synthetic", lifecycle: "ready", credentialState: "saved", duoState: "pending" }], activeProfileId: "synthetic" },
])("refuses enrollment before starting the dashboard or opening a browser", async registry => {
  seams.readRegistry.mockReturnValue(registry);
  const useSession = vi.fn(async () => undefined);
  await expect(withHeadlessCopySignin(useSession)).rejects.toThrow("copy-signin-headless-enrollment-required");
  expect(seams.launchDashboard).not.toHaveBeenCalled();
  expect(seams.launchBrowser).not.toHaveBeenCalled();
  expect(useSession).not.toHaveBeenCalled();
  expect(seams.release).toHaveBeenCalled();
  expect(seams.close).toHaveBeenCalled();
});

it("keeps the Windows data root and the branch binding in the headless children of a parent with no binding", () => {
  const id = randomUUID(), binding = { branch: "task/demo", profile: "development", folder: "branch-task-demo",
    backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003 } as const;
  const env = headlessChildEnvironment({ LOCALAPPDATA: seams.home }, { id, binding, workspace: "/synthetic/branch-task-demo" }, "nonce");
  expect(env).toMatchObject({ LOCALAPPDATA: seams.home, [RUNTIME_PROFILE_ENV]: "branch:task/demo",
    [BRANCH_BINDING_ENV]: JSON.stringify({ id, binding }), [DASHBOARD_LAUNCH_NONCE_ENV]: "nonce" });
});

it("drops a stray binding and forwards the local data root only on Windows", () => {
  const env = headlessChildEnvironment({ LOCALAPPDATA: seams.home, [BRANCH_BINDING_ENV]: "{}" }, undefined, "nonce");
  expect(env[RUNTIME_PROFILE_ENV]).toBe("development");
  expect(env[BRANCH_BINDING_ENV]).toBeUndefined();
  expect(env.LOCALAPPDATA).toBe(process.platform === "win32" ? seams.home : undefined);
});
