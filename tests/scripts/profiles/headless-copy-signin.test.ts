import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordCheckoutBranch } from "../../../scripts/dev/checkout-profile.js";
import { gitInCheckout, initGitCheckout } from "../../support/helpers/checkout-git.js";
import { withHeadlessCopySignin } from "../../../scripts/profiles/headless-copy-signin.js";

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
  mkdirSync(join(seams.home, "Projects"));
  const checkout = join(seams.home, "Projects", "hr-relay-dev");
  gitInCheckout(seams.home, ["worktree", "add", "--detach", checkout, "HEAD"]);
  recordCheckoutBranch(args => gitInCheckout(checkout, args), "development");
});

afterEach(() => { rmSync(seams.home, { recursive: true, force: true }); });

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
