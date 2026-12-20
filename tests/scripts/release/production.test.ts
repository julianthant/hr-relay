import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { backendBundle } from "../../../scripts/dev/relay-start.js";
import { captureCheckoutLauncher, installCheckout, releaseRepository } from "../../support/fixtures/release/production.js";
import * as sessions from "../../../scripts/release/production-session.js";
import { productionRelease } from "../../../scripts/release/production.js";
import * as smoke from "../../../scripts/release/production-smoke.js";
import { runRelease } from "../../../scripts/release/release.js";
const pause = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:timers/promises", async original => ({ ...await original<typeof import("node:timers/promises")>(), setTimeout: pause }));
const pending = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../../src/backend/storage/maintenance/shutdown-backup-launch.js", () => ({ hasPendingShutdownBackup: pending }));
vi.mock("playwright", () => ({ chromium: { launch: vi.fn() } }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(), fork: vi.fn(), spawn: vi.fn(), spawnSync: vi.fn(),
}));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: vi.fn(), userInfo: () => ({ homedir: homedir() }),
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(),
  acquireRuntimeLifetimeLock: vi.fn(),
}));
const active = { state: "active", profileId: "11111111-1111-4111-8111-111111111111", epoch: 1, duoState: "ready" };
const privateDiagnostic = "private\ndiagnostic";
const temporaries: string[] = [];
afterEach(() => {
  pending.mockReset();
  pause.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const home of temporaries.splice(0)) rmSync(home, { recursive: true, force: true });
});
function temporaryHome() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-smoke-test-"));
  temporaries.push(home);
  return home;
}
function failedRelease(previous: boolean, { postSmokeLookup, checkLookupSubject, competingListener = false, failedBuilds = [], listener, publishedTree, verifyTooling = () => {} }: {
  publishedTree?: string; verifyTooling?: (tree: string) => void;
  listener?: { home: string; command: string };
  postSmokeLookup?: () => Promise<void>;
  checkLookupSubject?: Parameters<ReturnType<typeof productionRelease>["deployAndRestartDashboard"]>[1];
  competingListener?: boolean;
  failedBuilds?: readonly ("attempted" | "previous")[];
} = {}) {
  const home = listener?.home ?? temporaryHome(), checkout = join(home, "Projects", "hr-relay-production");
  const report = vi.fn<(message: string) => void>();
  const operations: string[] = [];
  const child = Object.assign(new EventEmitter(), { pid: 4321, exitCode: null, signalCode: null, unref: vi.fn() });
  let running = false;
  const { github, git, before, attempted, head } = releaseRepository(checkout, previous, operations, { report, ...(publishedTree === undefined ? {} : { publishedTree }) });
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  if (postSmokeLookup === undefined) installCheckout(checkout, "failed: workspace\n", 1);
  else installCheckout(checkout, `passed ${sessions.workspaceProof(active)}\n`);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/environment")) return Response.json({ kind: "installed", profile: "production" });
    if (!url.endsWith("/profile/state")) throw new Error("Unexpected dashboard request");
    const session = new Headers(init.headers).get("x-relay-session");
    return Response.json(active, session === null ? { headers: { "x-relay-session": "active." + "a".repeat(64) } } : {});
  }));
  if (postSmokeLookup !== undefined) vi.spyOn(smoke, "probeProductionPersonLookup").mockImplementation(postSmokeLookup);
  vi.mocked(homedir).mockReturnValue(home);
  vi.mocked(acquireRuntimeLifetimeLock).mockImplementation(async () => {
    const actual = await vi.importActual<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(
      "../../../src/backend/storage/admission/lifetime-lock.js",
    );
    const lock = await actual.acquireRuntimeLifetimeLock(0);
    const close = lock.close.bind(lock);
    vi.spyOn(lock, "close").mockImplementation(async () => {
      await close();
      operations.push("unlock");
    });
    operations.push("lock");
    return lock;
  });
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    expect(pid).toBe(-child.pid);
    if (!running) throw Object.assign(new Error("Exited"), { code: "ESRCH" });
    expect(signal).toBe("SIGTERM");
    running = false;
    operations.push("stop dashboard");
    return true;
  });
  vi.mocked(spawn).mockImplementation((program, args) => {
    expect([program, ...(args ?? [])]).toEqual([process.execPath, join(checkout, "scripts", "dev", "relay-start.ts"), "serve"]);
    operations.push("start dashboard");
    running = true;
    return child as unknown as ReturnType<typeof spawn>;
  });
  vi.mocked(spawnSync).mockImplementation(() => {
    const competingPid = competingListener && operations.includes("stop dashboard") ? "4322" : "";
    const stdout = running ? String(child.pid) : competingPid;
    return { status: stdout === "" ? 1 : 0, stdout, stderr: "" } as ReturnType<typeof spawnSync>;
  });
  vi.mocked(execFileSync).mockImplementation((program, args = []) => {
    const command = args.join(" ");
    if (program === "lsof") return `n${checkout}`;
    if (program === "ps") return command.endsWith("pgid=") ? String(child.pid) : listener?.command ?? `node ${backendBundle(checkout).entry("a".repeat(64))}`;
    operations.push(`${program} ${command}`.replace(` -C ${checkout}`, ""));
    if (program === "npm") {
      if (command === "run web:build") {
        if (head() === attempted.commit && failedBuilds.includes("attempted")) throw new Error("New dashboard build failed.");
        if (head() === before.commit && failedBuilds.includes("previous")) throw new Error("Previous dashboard build failed.");
      }
      return "";
    }
    return git(program, args, command);
  });
  const production = productionRelease(report);
  return {
    attempted, before, operations, report, checkout, kill,
    release: async () => {
      try {
        await runRelease(false, {
          printPlan: () => {},
          verifyPromotion: () => verifyTooling(github.verifyPromotion()),
          stopIdleDashboard: () => production.stopIdleDashboard(),
          publish: () => github.publish(),
          syncStaging: () => github.syncStaging(),
          deployAndRestartDashboard: () => production.deployAndRestartDashboard(github.target(), checkLookupSubject ?? (async () => ({ exitCode: 0, output: "" })), verifyTooling),
        });
      } finally { await production.close(); }
    },
  };
}

describe("failed production release", () => {
  it("recognizes the backend spawned by the checkout serve command", async () => {
    const home = temporaryHome(), root = resolve(import.meta.dirname, "../../..");
    const { code, command, intercepted, backendArguments } = await captureCheckoutLauncher(home, root);
    expect(code).toBe(1);
    expect(vi.mocked(spawn).mock.results.at(-1)?.value).toBe(intercepted);
    expect(command).toContain("b".repeat(64));
    const entry = backendBundle(root).entry("b".repeat(64));
    expect(backendArguments).toEqual([entry]);
    expect(command).toBe(`${process.execPath} ${entry}`);
    const checkout = join(home, "Projects", "hr-relay-production");
    const listener = { home, command: command.replace(root, checkout) };
    const { release, operations } = failedRelease(true, { listener });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
    expect(operations).toContain("stop dashboard");
  });
  it("refuses a different backend entry in the production checkout", async () => {
    const home = temporaryHome();
    const directory = join(home, "Projects", "hr-relay-production", "dist", "backend", "a".repeat(64));
    const other = join(directory, "other.js");
    const listener = { home, command: `node ${join(directory, "relay-backend.js")} ${other}` };
    const { release } = failedRelease(true, { listener });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at dashboard startup.");
    expect(fetch).not.toHaveBeenCalled();
    listener.command = `node ${other}`;
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at dashboard startup.");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["build", "published tree", "changed tooling"])("rebuilds the previous verified tag under the original lifetime lock after %s failure", async failure => {
    const checked = vi.fn(async () => ({ exitCode: 0, output: "" }));
    const proof = vi.fn<(tree: string) => void>().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Changed tooling."); });
    const { attempted, before, operations, release, report } = failedRelease(true, { checkLookupSubject: checked, verifyTooling: proof,
      ...(failure === "build" ? { failedBuilds: ["attempted"] as const } : failure === "published tree" ? { publishedTree: "2".repeat(40) } : {}), });
    await expect(release()).rejects.toThrow(failure === "build" ? /^New dashboard build failed\.$/u : failure === "published tree" ? /Published release tree differs/u : /^Changed tooling\.$/u);
    expect(checked).not.toHaveBeenCalled();
    expect(operations.filter(operation => operation === "lock" || operation === "unlock")).toEqual(["lock", "unlock"]);
    expect(operations.indexOf("lock")).toBeLessThan(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`));
    expect(operations.slice(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`))).toEqual([
      `git switch --detach refs/tags/${attempted.tag}`, "npm ci", "npm run web:build",
      ...(failure === "build" ? [] : ["npm run build:backend"]),
      "git rev-parse --show-toplevel", "git remote get-url origin", "git status --porcelain --untracked-files=all",
      `git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/${before.tag}:refs/tags/${before.tag}`, `git rev-parse refs/tags/${before.tag}^{commit}`,
      `git switch --detach refs/tags/${before.tag}`, "npm ci", "npm run web:build", "npm run build:backend", "unlock",
    ]);
    expect(operations).not.toContain("start dashboard");
    expect(report).toHaveBeenCalledWith(`GitHub main remains at the new merge ${attempted.commit}. The production checkout is at ${before.tag}. The dashboard is stopped.`);
  });
  it("reports unconfirmed rollback if rebuilding the previous tag also fails", async () => {
    const { before, operations, release, report } = failedRelease(true, { failedBuilds: ["attempted", "previous"] });
    await expect(release()).rejects.toThrow("New dashboard build failed. Local rollback could not be confirmed.");
    expect(operations.slice(-4)).toEqual([`git switch --detach refs/tags/${before.tag}`, "npm ci", "npm run web:build", "unlock"]);
    expect(operations).not.toContain("start dashboard");
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("The dashboard is stopped."));
  });
  it("stops the dashboard and rebuilds the previous published tag under stopped custody", async () => {
    const checkLookupSubject = vi.fn(async () => ({ exitCode: 0, output: "" }));
    const { attempted, before, operations, release, report } = failedRelease(true, {
      checkLookupSubject, failedBuilds: ["attempted"],
    });
    const inspectListener = vi.mocked(spawnSync);
    inspectListener.mockReturnValue({ status: 0, stdout: "4321", stderr: "" } as ReturnType<typeof spawnSync>);
    const verifyBackup = vi.fn(async () => {
      expect(operations.at(-1)).toBe("lock");
      expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
    });
    const quit = vi.spyOn(sessions, "quitIdleDashboard").mockImplementationOnce(async assertListener => {
      assertListener();
      operations.push("stop dashboard");
      inspectListener.mockReturnValue({ status: 1, stdout: "", stderr: "" } as ReturnType<typeof spawnSync>);
      return verifyBackup;
    });
    await expect(release()).rejects.toThrow(/^New dashboard build failed\.$/u);
    expect(quit).toHaveBeenCalledOnce();
    expect(verifyBackup).toHaveBeenCalledOnce();
    expect(checkLookupSubject).not.toHaveBeenCalled();
    expect(operations).toContain(`git rev-parse refs/tags/${before.tag}^{commit}`);
    expect(operations.filter(command => /dashboard$|^(?:un)?lock$|^git switch|^npm /u.test(command))).toEqual([
      "stop dashboard", "lock", `git switch --detach refs/tags/${attempted.tag}`, "npm ci", "npm run web:build",
      `git switch --detach refs/tags/${before.tag}`, "npm ci", "npm run web:build", "npm run build:backend", "unlock",
    ]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub main remains at the new merge ${attempted.commit}. The production checkout is at ${before.tag}. The dashboard is stopped.`);
  });
  it("checks the fixed subject under the release lock before spawning the dashboard", async () => {
    const lookup = vi.fn(async () => {});
    const checked = vi.fn();
    const { before, checkout, operations, release, report } = failedRelease(true, {
      postSmokeLookup: lookup,
      checkLookupSubject: async (lock, root) => {
        lock.assertHeld();
        checked(root);
        return { exitCode: 1, output: privateDiagnostic };
      },
    });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at Person Lookup test-data check.");
    expect(checked).toHaveBeenCalledExactlyOnceWith(checkout);
    expect(report).toHaveBeenCalledWith(expect.stringContaining("Checkout rollback cannot undo storage conversion."));
    expect(operations.filter(operation => operation === "lock" || operation === "unlock")).toEqual(["lock", "unlock"]);
    expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
    expect(operations).not.toContain("start dashboard");
    expect(lookup).not.toHaveBeenCalled();
    expect(report.mock.calls.flat().join("\n")).not.toContain(privateDiagnostic);
  });
  it("stops the dashboard at the verified target under stopped custody", async () => {
    const { attempted, operations, release, report } = failedRelease(true);
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
    expect(operations.slice(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`))).toEqual([
      `git switch --detach refs/tags/${attempted.tag}`, "npm ci", "npm run web:build", "npm run build:backend", "unlock",
      "start dashboard", "git rev-parse --abbrev-ref HEAD", "git rev-parse HEAD",
      `git rev-parse refs/tags/${attempted.tag}^{commit}`, "stop dashboard", "lock",
      "git rev-parse HEAD", "unlock",
    ]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub main remains at the new merge ${attempted.commit}. The production checkout remains at ${attempted.tag}. The dashboard is stopped.`);
  });
  it("leaves the dashboard stopped when there is no previous published tag", async () => {
    const { attempted, operations, release, report } = failedRelease(false);
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
    expect(operations.filter(command => command.startsWith("git switch"))).toEqual([`git switch --detach refs/tags/${attempted.tag}`]);
    expect(operations.slice(-4)).toEqual(["stop dashboard", "lock", "git rev-parse HEAD", "unlock"]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub main remains at the new merge ${attempted.commit}. The production checkout remains at ${attempted.tag}. The dashboard is stopped.`);
  });
  it("reports unconfirmed rollback if a competing listener remains on the first release", async () => {
    const { attempted, operations, release, report } = failedRelease(false, { competingListener: true });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace. Stopped forward recovery custody could not be confirmed.");
    expect(operations.filter(command => command.startsWith("git switch"))).toEqual([`git switch --detach refs/tags/${attempted.tag}`]);
    expect(operations.slice(-3)).toEqual(["stop dashboard", "lock", "unlock"]);
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("The dashboard is stopped."));
  });
  it("keeps the target when the lookup fails after smoke passes", async () => {
    const lookup = vi.fn(async () => { throw new Error(privateDiagnostic); });
    const { before, operations, release, report } = failedRelease(true, { postSmokeLookup: lookup });
    pending.mockImplementation(() => operations.at(-1) === "stop dashboard");
    pause.mockImplementationOnce(async () => { operations.push("backup finished"); });
    await expect(release()).rejects.toThrow(/^Production release lookup failed\.$/u);
    expect(operations).toContain("backup finished");
    const smoke = report.mock.calls.findIndex(([message]) => message.startsWith("Production dashboard smoke passed"));
    expect(smoke).toBeGreaterThanOrEqual(0);
    expect(report.mock.invocationCallOrder[smoke]).toBeLessThan(lookup.mock.invocationCallOrder[0]);
    expect(lookup).toHaveBeenCalledOnce();
    expect(operations.filter(command => command.endsWith(" dashboard"))).toEqual(["start dashboard", "stop dashboard"]);
    expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
    expect(report).not.toHaveBeenCalledWith("The production dashboard is ready.");
  });
  it("keeps the safe lookup check name during forward recovery", async () => {
    const lookup = async () => { throw new smoke.ProductionSmokeError("Person Lookup write safety"); };
    const { before, operations, release } = failedRelease(true, { postSmokeLookup: lookup });
    await expect(release()).rejects.toThrow(/^Production dashboard smoke failed at Person Lookup write safety\.$/u);
    expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
  });
});
it.each(["missing", "non-repository", "wrong origin"])("refuses a %s production worktree", async scenario => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-"));
  const checkout = join(home, "Projects", "hr-relay-production");
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(execFileSync).mockImplementation(actual.execFileSync);
  try {
    if (scenario !== "missing") mkdirSync(checkout, { recursive: true });
    if (scenario === "wrong origin") {
      execFileSync("git", ["-C", checkout, "init", "-q"]);
      execFileSync("git", ["-C", checkout, "remote", "add", "origin", home]);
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
it("preserves an older listener and stops before publication when it cannot open a workspace", async () => {
  const { release, operations, report, kill } = failedRelease(true);
  vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: "4321", stderr: "" } as ReturnType<typeof spawnSync>);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ kind: "installed", profile: "production" }))
    .mockResolvedValueOnce(Response.json({ state: "signed-out" }));
  await expect(release()).rejects.toThrow("use its Quit command when idle");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(kill).not.toHaveBeenCalled();
  expect(operations).not.toContain("lock");
  expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
});
it("stops at the target after a failed session read without starting lookup", async () => {
  const lookup = vi.fn(async () => {});
  const { release, operations, before, report } = failedRelease(true, { postSmokeLookup: lookup });
  report.mockImplementation(message => {
    if (message.startsWith("Production dashboard smoke passed")) vi.mocked(fetch).mockRejectedValueOnce(new Error(privateDiagnostic));
  });
  await expect(release()).rejects.toThrow(/^Production release lookup failed\.$/u);
  expect(lookup).not.toHaveBeenCalled();
  expect(operations).toContain("stop dashboard");
  expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
});
it.each([null, { epoch: 2 }, { profileId: "22222222-2222-4222-8222-222222222222" }])("blocks lookup for missing or mismatched browser proof %j", async change => {
  const lookup = vi.fn(async () => {});
  const { release, operations, before, checkout } = failedRelease(true, { postSmokeLookup: lookup });
  const output = change === null ? "passed\n" : `passed ${sessions.workspaceProof({ ...active, ...change })}\n`;
  installCheckout(checkout, output);
  await expect(release()).rejects.toThrow(change === null ? "failed at release checkout probe." : "failed at workspace.");
  expect(lookup).not.toHaveBeenCalled();
  expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
});
function appliedQuit(verify: () => Promise<void>) {
  vi.mocked(spawnSync).mockReturnValueOnce({ status: 0, stdout: "4321", stderr: "" } as ReturnType<typeof spawnSync>);
  vi.spyOn(sessions, "quitIdleDashboard").mockResolvedValueOnce(verify);
}
it("refuses an applied quit without a matching shutdown copy under the final lock", async () => {
  const { release, operations, report } = failedRelease(true);
  appliedQuit(async () => { throw new Error(privateDiagnostic); });
  await expect(release()).rejects.toThrow("Could not verify the shutdown backup");
  expect(operations.slice(-2)).toEqual(["lock", "unlock"]);
  expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
});
it("releases a raced lock and verifies this quit before publishing and running lookup once", async () => {
  const lookup = vi.fn(async () => {});
  const { release, operations, report } = failedRelease(true, { postSmokeLookup: lookup });
  appliedQuit(async () => {
    expect(operations.slice(-3)).toEqual(["lock", "unlock", "lock"]);
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
    operations.push("verified");
  });
  pending.mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(true);
  pause.mockImplementationOnce(async () => { expect(operations.at(-1)).toBe("unlock"); });
  await release();
  expect(pause).toHaveBeenCalledOnce();
  expect(operations).toContain("verified");
  expect(lookup).toHaveBeenCalledOnce();
  expect(report).toHaveBeenLastCalledWith("The production dashboard is ready.");
});
it("waits without custody for a stopped backup and refuses publication at ten minutes", async () => {
  const { release, operations, report } = failedRelease(true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  pending.mockReturnValue(true);
  pause.mockImplementation(async () => { now += 60_000; });
  await expect(release()).rejects.toThrow("Shutdown backup is unfinished");
  expect(now).toBe(600_000);
  expect(operations).not.toContain("lock");
  expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
});
it.each(["publication", "rollback", "held rollback"])("refuses invalid pending evidence before %s", async phase => {
  const { release, operations, report, before, checkout } = failedRelease(true, {
    ...(phase === "held rollback" ? { failedBuilds: ["attempted"] as const } : {}),
  });
  const workspace = join(checkout, "synthetic-workspace");
  const root = join(workspace, rebuildRuntimeIsolation.stateRoot);
  mkdirSync(dirname(root), { recursive: true });
  writeFileSync(root, "invalid parent");
  const actual = await vi.importActual<typeof import("../../../src/backend/storage/maintenance/shutdown-backup-launch.js")>(
    "../../../src/backend/storage/maintenance/shutdown-backup-launch.js",
  );
  pending.mockImplementation(() => {
    if (phase === "publication" || operations.some(command => command.startsWith("git switch"))) return actual.hasPendingShutdownBackup(workspace);
    return false;
  });
  await expect(release()).rejects.toThrow(phase === "publication" ? /ENOTDIR/u : phase === "held rollback" ? /Local rollback could not be confirmed/u : /Stopped forward recovery custody could not be confirmed/u);
  expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
  if (phase === "publication") {
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
    expect(operations.some(command => command.startsWith("git switch"))).toBe(false);
  }
});
