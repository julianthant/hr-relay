import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { productionRelease } from "../../../scripts/release/production.js";
import * as sessions from "../../../scripts/release/production-session.js";
import { runRelease } from "../../../scripts/release/release.js";
import { bindLauncherLock, closeServer } from "../../../scripts/dev/launcher-bind.js";
import { backendBundle } from "../../../scripts/dev/relay-start.js";
import { verifyToolingTree } from "../../../scripts/release/tooling-tree.js";
import { remote } from "../../../scripts/release/github.js";
import { applicationDataWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { gitInCheckout } from "../../support/helpers/checkout-git.js";

type CheckoutGit = (program: string, args: readonly string[], options?: object) => string;
const children = vi.hoisted(() => ({
  realGit: false,
  execFileSync: vi.fn<CheckoutGit>(),
  fork: vi.fn(() => { throw new Error("Unexpected backend build."); }),
  spawnSync: vi.fn<(program: string, args: readonly string[]) => { status: number; stdout: string; stderr: string }>(),
}));

const wait = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: wait,
}));
vi.mock("../../../scripts/dev/launcher-bind.js", () => ({
  bindLauncherLock: vi.fn(), closeServer: vi.fn(), holdsLauncherBind: vi.fn(() => true),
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
    fork: children.fork,
  };
});
vi.mock("../../../src/backend/storage/maintenance/shutdown-markers.js", async original => ({
  ...await original<typeof import("../../../src/backend/storage/maintenance/shutdown-markers.js")>(),
  shutdownBackupDispositionBeforeLock: () => "settled", shutdownBackupPendingWithLock: () => false,
}));
vi.mock("../../../src/backend/storage/admission/release-control.js", () => ({ assertStoppedReleaseControl: vi.fn() }));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(), applicationDataWorkspace: vi.fn(),
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(), acquireRuntimeLifetimeLock: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(applicationDataWorkspace).mockReset();
  children.realGit = false;
  children.execFileSync.mockReset();
  children.spawnSync.mockReset();
  children.fork.mockClear();
  wait.mockReset();
  vi.mocked(bindLauncherLock).mockReset().mockResolvedValue(new Server());
  vi.mocked(closeServer).mockReset().mockResolvedValue(undefined);
  for (const key of Object.keys(process.env).filter(key => key.startsWith("GIT_"))) vi.stubEnv(key, undefined);
});

function quitCheckout(checkout: string, home: string) {
  mkdirSync(checkout, { recursive: true });
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  vi.mocked(homedir).mockReturnValue(home);
  vi.mocked(applicationDataWorkspace).mockReturnValue(join(home, "synthetic-workspace"));
  children.execFileSync.mockImplementation((program, args) => {
    if (program === "lsof") return `n${checkout}`;
    if (program === "ps") return `node ${backendBundle(checkout).entry("a".repeat(64))}`;
    expect(program).toBe("git");
    switch (args.slice(8).join(" ")) {
      case "rev-parse --show-toplevel": return checkout;
      case "remote get-url origin": return remote;
      case "rev-parse --verify HEAD^{tree}": return "b".repeat(40);
      case "ls-files -v":
      case "status --porcelain=v1 --untracked-files=all --ignore-submodules=none": return "";
    }
    throw new Error("Unexpected checkout command.");
  });
}

function processOutput(stdout: string, stderr = "") {
  return { status: stdout === "" ? 1 : 0, stdout, stderr };
}

const pollAdvance = new Map([["launcher timeout", 60_000], ["exit at deadline", 60_000], ["exit after deadline", 60_001],
  ["launcher PID reused", 60_000], ["launcher probe denied", 60_000]]);

it.each(["launcher exits late", "backend exits late", "launcher timeout", "backend replaced", "launcher replaced", "failed observation",
  "launcher lock occupied", "exit with ps diagnostic", "exit at deadline", "exit after deadline", "launcher PID reused", "launcher probe denied"])(
  "requires stopped process and lock custody before publication when %s",
  async scenario => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-quit-custody-"));
    const release = productionRelease(vi.fn());
    const events: string[] = [];
    const publish = vi.fn(() => { events.push("publish"); });
    const syncStaging = vi.fn(() => { events.push("sync"); });
    let draining = false, replaced = false, now = 0;
    const delayed = scenario.endsWith("exits late") || scenario === "exit at deadline";
    const oldPid = scenario === "backend exits late" ? "4321" : "4320";
    const remains = () => ["launcher timeout", "launcher PID reused", "launcher probe denied"].includes(scenario);
    const psShowsOldPid = (pid: string) => pid === oldPid && (now === 0 || remains());
    try {
      quitCheckout(join(home, "Projects", "hr-relay-production"), home);
      vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        expect([4320, 4321]).toContain(pid);
        expect(signal).toBe(0);
        if (!draining) throw new Error("Unexpected PID probe before quit.");
        if (scenario === "failed observation") throw Object.assign(new Error("PID probe failed"), { code: "EINVAL" });
        if (pid === 4320 && scenario === "launcher probe denied") throw Object.assign(new Error("PID probe denied"), { code: "EPERM" });
        if (String(pid) === oldPid && (remains() || now === 0 && (delayed || scenario === "exit after deadline"))) return true;
        throw Object.assign(new Error("PID absent"), { code: "ESRCH" });
      });
      const acquire = vi.mocked(acquireRuntimeLifetimeLock).mockReset().mockImplementation(async () => {
        events.push("runtime held");
        const actual = await vi.importActual<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(
          "../../../src/backend/storage/admission/lifetime-lock.js",
        );
        return actual.acquireRuntimeLifetimeLock(0);
      });
      vi.spyOn(performance, "now").mockImplementation(() => now);
      wait.mockImplementation(async () => {
        now += pollAdvance.get(scenario) ?? 1000;
        events.push("wait");
      });
      vi.mocked(bindLauncherLock).mockImplementation(async port => {
        expect(port).toBe(3944);
        if (scenario === "launcher lock occupied") return undefined;
        events.push("launcher held");
        return new Server();
      });
      vi.mocked(closeServer).mockImplementation(async () => { events.push("launcher released"); });
      children.spawnSync.mockImplementation((program, args) => {
        if (program === "lsof") return processOutput(draining || scenario === "launcher lock occupied" ? "" : "4321");
        if (program === "/usr/sbin/lsof") return processOutput("4320");
        expect(program).toBe("/bin/ps");
        const backend = args[1] === "4321";
        if (draining) {
          if (["failed observation", "exit with ps diagnostic"].includes(scenario)) return processOutput("", "ps failed");
          if (scenario === "launcher probe denied" || !psShowsOldPid(args[1])) return processOutput("");
        }
        const changed = draining && scenario === "launcher PID reused"
          || replaced && scenario === (backend ? "backend replaced" : "launcher replaced");
        return processOutput(`${backend ? "4320" : "1"} Sun Dec 20 10:00:0${changed ? "1" : "0"} 2026\n`);
      });
      const quit = vi.spyOn(sessions, "quitIdleDashboard").mockImplementation(async assertListener => {
        assertListener();
        replaced = true;
        assertListener();
        draining = true;
        events.push("quit applied");
        return async assertStopped => {
          assertStopped();
          events.push("backup verified");
          assertStopped();
        };
      });
      const promote = runRelease(false, {
        printPlan: vi.fn(), verifyPromotion: vi.fn(), stopIdleDashboard: release.stopIdleDashboard,
        publish, syncStaging, deployAndRestartDashboard: vi.fn(),
      });
      if (delayed || scenario === "exit with ps diagnostic") {
        await promote;
        expect(events).toEqual(["quit applied", ...(delayed ? ["wait"] : []), "launcher held", "runtime held", "backup verified", "publish", "sync"]);
        await release.close();
        expect(events.at(-1)).toBe("launcher released");
      } else {
        const reason = scenario.endsWith("replaced") ? "Could not verify dashboard ownership"
          : remains() || scenario === "exit after deadline" ? "did not prove exit in time"
          : scenario === "failed observation" ? "could not observe whether pid 4321 is still running (EINVAL)"
          : "Could not acquire stopped production launcher custody";
        await expect(promote).rejects.toThrow(reason);
        expect(publish).not.toHaveBeenCalled();
        expect(syncStaging).not.toHaveBeenCalled();
        expect(acquire).not.toHaveBeenCalled();
        if (scenario === "launcher lock occupied") expect(quit).not.toHaveBeenCalled();
      }
    } finally {
      await release.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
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

function checkoutGitResponse(command: string, fixture: {
  fault: string;
  switched: boolean;
  checkout: string;
  tooling: string;
  commit: string;
  target: { tag: string; tree: string };
  changedByBuild: boolean;
  operations: string[];
  markSwitched: () => void;
}) {
  const { fault, commit, target, changedByBuild, operations, markSwitched } = fixture;
  const { root, index, head } = checkoutProof(fixture);
  switch (command) {
    case "rev-parse --show-toplevel": return root;
    case "remote get-url origin": return remote;
    case "rev-parse --verify HEAD^{tree}": return target.tree;
    case "ls-files -v": return index;
    case "status --porcelain=v1 --untracked-files=all --ignore-submodules=none": return changedByBuild ? " M tracked.ts" : "";
    case "rev-parse --abbrev-ref HEAD": return "HEAD";
    case "rev-parse HEAD": return head;
    case "rev-parse --verify refs/remotes/origin/main":
      expect(operations.at(-2)).toBe(`git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/${target.tag}:refs/tags/${target.tag}`);
      return fault === "advanced main" ? "e".repeat(40) : commit;
    case `rev-parse refs/tags/${target.tag}^{commit}`: return commit;
    case `fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/${target.tag}:refs/tags/${target.tag}`: return "";
    case `switch --detach refs/tags/${target.tag}`:
      markSwitched();
      return "";
  }
  throw new Error("Unexpected checkout command.");
}

it.each(["hidden before", "hidden after", "changed root", "wrong revision", "unapproved target", "advanced main", "changes during web build"])("refuses a production checkout with %s despite clean separate tooling", async fault => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-roots-"));
  const checkout = join(home, "Projects", "hr-relay-production"), tooling = join(home, "tooling");
  const commit = "a".repeat(40), tree = "b".repeat(40);
  const target = { tag: "v2026.12.20", commit, tree, approvedTree: fault === "unapproved target" ? "d".repeat(40) : tree };
  const operations: string[] = [];
  let switched = false, changedByBuild = false;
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
    vi.mocked(applicationDataWorkspace).mockReturnValue(join(home, "synthetic-workspace"));
    children.spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "" });
    vi.mocked(acquireRuntimeLifetimeLock).mockImplementation(async () => {
      const actual = await vi.importActual<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(
        "../../../src/backend/storage/admission/lifetime-lock.js",
      );
      return actual.acquireRuntimeLifetimeLock(0);
    });
    children.execFileSync.mockImplementation((program, args) => {
      if (program === "npm" && fault === "changes during web build") {
        const command = args.join(" ");
        operations.push(`npm ${command}`);
        expect(["ci", "run web:build"]).toContain(command);
        changedByBuild ||= command === "run web:build";
        return "";
      }
      const command = args.slice(8).join(" ");
      operations.push(`${program} ${command}`);
      expect(program).toBe("git");
      expect(args[3]).toBe(checkout);
      return checkoutGitResponse(command, {
        fault, switched, checkout, tooling, commit, target, changedByBuild, operations,
        markSwitched: () => { switched = true; },
      });
    });
    if (fault === "hidden before") {
      await expect(release.stopIdleDashboard()).rejects.toThrow("hidden index entries");
      expect(switched).toBe(false);
    } else {
      await release.stopIdleDashboard();
      const checked = vi.fn();
      const deployed = release.deployAndRestartDashboard(target, checked, () => verifyToolingTree(tree, tooling, proof));
      await expect(deployed).rejects.toThrow(fault === "changes during web build"
        ? "Production checkout has local changes or hidden index entries. Stopped forward recovery custody could not be confirmed." : fault === "advanced main"
        ? "Fetched origin/main differs from the approved release commit." : "Stopped forward recovery custody could not be confirmed");
      expect(switched).toBe(fault !== "unapproved target" && fault !== "advanced main");
      expect(checked).not.toHaveBeenCalled();
    }
    expect(operations.some(command => /^(?:npm|git fetch)/u.test(command))).toBe(fault !== "hidden before" && fault !== "unapproved target");
    expect(operations.filter(command => command.startsWith("npm"))).toEqual(fault === "changes during web build" ? ["npm ci", "npm run web:build"] : []);
    expect(children.fork).not.toHaveBeenCalled();
  } finally {
    await release.close();
    rmSync(home, { recursive: true, force: true });
  }
});
