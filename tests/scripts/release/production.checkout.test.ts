import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { productionRelease } from "../../../scripts/release/production.js";
import { verifyToolingTree } from "../../../scripts/release/tooling-tree.js";
import { remote } from "../../../scripts/release/github.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { gitInCheckout } from "../../support/helpers/checkout-git.js";

type CheckoutGit = (program: string, args: readonly string[], options?: object) => string;
const children = vi.hoisted(() => ({
  realGit: false,
  execFileSync: vi.fn<CheckoutGit>(),
  spawnSync: vi.fn<() => { status: number; stdout: string; stderr: string }>(),
}));

vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: vi.fn(), userInfo: () => ({ homedir: homedir() }),
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<{ execFileSync: CheckoutGit }>();
  return {
    ...actual,
    execFileSync: (...args: Parameters<CheckoutGit>) => {
      if (!children.realGit) return children.execFileSync(...args);
      if (args[0] !== "git") throw new Error("Expected a synthetic Git checkout command.");
      return actual.execFileSync(...args);
    },
    spawnSync: children.spawnSync,
  };
});
vi.mock("../../../src/backend/storage/maintenance/shutdown-backup-launch.js", () => ({ hasPendingShutdownBackup: () => false }));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(), acquireRuntimeLifetimeLock: vi.fn(),
}));
beforeEach(() => {
  children.realGit = false;
  children.execFileSync.mockReset();
  children.spawnSync.mockReset();
  for (const key of Object.keys(process.env).filter(key => key.startsWith("GIT_"))) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["missing", "non-repository", "wrong origin"])("refuses a %s production worktree", async scenario => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-"));
  const checkout = join(home, "Projects", "hr-relay-production");
  children.realGit = true;
  try {
    if (scenario !== "missing") mkdirSync(checkout, { recursive: true });
    if (scenario === "wrong origin") {
      gitInCheckout(checkout, ["init", "-q"]);
      gitInCheckout(checkout, ["remote", "add", "origin", home]);
    }
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    vi.mocked(homedir).mockReturnValue(home);
    await expect(productionRelease(vi.fn()).stopIdleDashboard()).rejects.toMatchObject({
      name: "ProductionCheckoutError", message: `Missing or invalid HR Relay production worktree at ${checkout}.`,
    });
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});

function checkoutProof({ fault, switched, checkout, tooling, commit }: { fault: string; switched: boolean; checkout: string; tooling: string; commit: string }) {
  return {
    root: switched && fault === "changed root" ? tooling : checkout,
    index: fault === "hidden before" || (switched && fault === "hidden after") ? "h tracked.ts" : "",
    head: fault === "wrong revision" ? "c".repeat(40) : commit,
  };
}

it.each(["hidden before", "hidden after", "changed root", "wrong revision", "unapproved target"])("refuses a production checkout with %s despite clean separate tooling", async fault => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-roots-"));
  const checkout = join(home, "Projects", "hr-relay-production"), tooling = join(home, "tooling");
  const commit = "a".repeat(40), tree = "b".repeat(40);
  const target = { tag: "v2026.12.20", commit, tree, approvedTree: fault === "unapproved target" ? "d".repeat(40) : tree };
  const operations: string[] = [];
  let switched = false;
  const release = productionRelease(vi.fn());
  try {
    mkdirSync(checkout, { recursive: true });
    mkdirSync(tooling);
    writeFileSync(join(tooling, "source.ts"), "synthetic");
    const proof = vi.fn((args: string[]) => {
      expect(args[3]).toBe(tooling);
      return args.at(-1) === "--show-toplevel" ? tooling : args.at(-1) === "HEAD^{tree}" ? tree : "";
    });
    verifyToolingTree(tree, tooling, proof);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    vi.mocked(homedir).mockReturnValue(home);
    children.spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "" });
    vi.mocked(acquireRuntimeLifetimeLock).mockImplementation(async () => {
      const actual = await vi.importActual<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(
        "../../../src/backend/storage/admission/lifetime-lock.js",
      );
      return actual.acquireRuntimeLifetimeLock(0);
    });
    children.execFileSync.mockImplementation((program, args) => {
      const command = args.slice(8).join(" ");
      operations.push(`${program} ${command}`);
      expect(program).toBe("git");
      expect(args[3]).toBe(checkout);
      const { root, index, head } = checkoutProof({ fault, switched, checkout, tooling, commit });
      switch (command) {
        case "rev-parse --show-toplevel": return root;
        case "remote get-url origin": return remote;
        case "rev-parse --verify HEAD^{tree}": return tree;
        case "ls-files -v": return index;
        case "status --porcelain=v1 --untracked-files=all --ignore-submodules=none": return "";
        case "rev-parse --abbrev-ref HEAD": return "HEAD";
        case "rev-parse HEAD": return head;
        case `rev-parse refs/tags/${target.tag}^{commit}`: return commit;
        case `fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/${target.tag}:refs/tags/${target.tag}`: return "";
        case `switch --detach refs/tags/${target.tag}`:
          switched = true;
          return "";
      }
      throw new Error("Unexpected checkout command.");
    });
    if (fault === "hidden before") {
      await expect(release.stopIdleDashboard()).rejects.toThrow("hidden index entries");
      expect(switched).toBe(false);
    } else {
      await release.stopIdleDashboard();
      const checked = vi.fn();
      await expect(release.deployAndRestartDashboard(target, checked, () => verifyToolingTree(tree, tooling, proof))).rejects.toThrow("Stopped forward recovery custody could not be confirmed");
      expect(switched).toBe(fault !== "unapproved target");
      expect(checked).not.toHaveBeenCalled();
    }
    expect(operations.some(command => /^(?:npm|git fetch)/u.test(command))).toBe(fault !== "hidden before" && fault !== "unapproved target");
    expect(operations.some(command => command.startsWith("npm"))).toBe(false);
  } finally {
    await release.close();
    rmSync(home, { recursive: true, force: true });
  }
});
