import { ChildProcess, execFileSync, fork, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { backendBundle } from "../../../scripts/dev/relay-start.js";
import { activeProductionWorkspace as active, captureCheckoutLauncher, installCheckout, mockProductionLaunch,
  productionFetch, productionProofCommands, releaseRepository, syntheticProductionQuit } from "../../support/fixtures/release/production.js";
import { syntheticBoundBuild, syntheticLauncherLock } from "../../support/fixtures/release/launcher-build.js";
import { holdSyntheticShutdown, syntheticAbandonedShutdownStage } from "../../support/fixtures/release/stopped-control.js";
import * as sessions from "../../../scripts/release/production-session.js";
import { productionRelease } from "../../../scripts/release/production.js";
import * as quitProcesses from "../../../scripts/release/production-processes.js";
import * as smoke from "../../../scripts/release/production-smoke.js";
import { runRelease } from "../../../scripts/release/release.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
const pause = vi.hoisted(() => vi.fn((ms: number) => ms === 5000 ? Promise.withResolvers<void>().promise : Promise.resolve()));
vi.mock("node:timers/promises", async original => ({ ...await original<typeof import("node:timers/promises")>(), setTimeout: pause }));
const pending = vi.hoisted(() => vi.fn<(workspace: string) => boolean>(() => false));
vi.mock("../../../src/backend/storage/maintenance/shutdown-markers.js", async original => {
  const actual = await original<typeof import("../../../src/backend/storage/maintenance/shutdown-markers.js")>();
  return { ...actual, shutdownBackupDispositionBeforeLock: (workspace: string) => !pending(workspace) ? "settled"
    : actual.shutdownBackupDispositionBeforeLock(workspace) === "publishing" ? "publishing" : "pending",
  shutdownBackupPendingWithLock: (workspace: string, lock: Parameters<typeof actual.shutdownBackupPendingWithLock>[1]) =>
    actual.shutdownBackupPendingWithLock(workspace, lock) || pending(workspace) };
});
vi.mock("../../../src/backend/storage/admission/release-control.js", () => ({ assertStoppedReleaseControl: vi.fn() }));
vi.mock("playwright", () => ({ chromium: { launch: vi.fn() } }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), execFileSync: vi.fn(), fork: vi.fn(), spawn: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: vi.fn(), userInfo: () => ({ homedir: homedir() }) }));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", async original => ({ ...await original<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(), applicationDataWorkspace: vi.fn() }));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", async original => ({ ...await original<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(), acquireRuntimeLifetimeLock: vi.fn() }));
const privateDiagnostic = "private\ndiagnostic", temporaries: string[] = [];
beforeEach(() => Object.keys(process.env).filter(key => key.startsWith("GIT_")).forEach(key => vi.stubEnv(key, undefined)));
afterEach(() => {
  pending.mockReset();
  pause.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const home of temporaries.splice(0)) rmSync(home, { recursive: true, force: true });
});
function temporaryHome() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-smoke-test-"));
  temporaries.push(home);
  return home;
}
function failedRelease(previous: boolean, { postSmokeLookup, checkLookupSubject, competingListener = false,
  failedBuilds = [], generation = "a".repeat(64), listener, publishedTree, initialHead, verifyTooling = () => {} }: {
  publishedTree?: string; initialHead?: string; verifyTooling?: (tree: string) => void; postSmokeLookup?: () => Promise<void>;
  listener?: { home: string; command: string }; generation?: string;
  checkLookupSubject?: Parameters<ReturnType<typeof productionRelease>["deployAndRestartDashboard"]>[1];
  competingListener?: boolean; failedBuilds?: readonly ("attempted" | "launcher")[];
} = {}) {
  const home = listener?.home ?? temporaryHome();
  const checkout = join(home, "Projects", "hr-relay-production");
  const workspace = join(home, "synthetic-workspace");
  const report = vi.fn<(message: string) => void>();
  const operations: string[] = [];
  const { github, git, before, attempted, head } = releaseRepository(checkout, previous, operations, {
    report, ...(publishedTree === undefined ? {} : { publishedTree }), ...(initialHead === undefined ? {} : { initialHead }) });
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  if (postSmokeLookup === undefined) installCheckout(checkout, "failed: workspace\n", 1);
  else installCheckout(checkout, `passed ${sessions.workspaceProof(active)}\n`);
  const dashboardFetch = vi.fn(productionFetch);
  vi.stubGlobal("fetch", dashboardFetch);
  if (postSmokeLookup !== undefined) vi.spyOn(smoke, "probeProductionPersonLookup").mockImplementation(postSmokeLookup);
  vi.mocked(homedir).mockReturnValue(home);
  vi.mocked(applicationDataWorkspace).mockReturnValue(workspace);
  const { child, kill } = mockProductionLaunch(checkout, operations, {
    competingListener, generation, target: { ...attempted, tree: publishedTree ?? "1".repeat(40) } });
  const buildChild = () => { const child = new ChildProcess();
    return child.on("exit", (code, signal) => { child.emit("close", code, signal); }); };
  vi.mocked(fork).mockImplementation(syntheticBoundBuild(buildChild, checkout, operations, () => failedBuilds.includes("launcher") ? 1 : 0));
  vi.mocked(execFileSync).mockImplementation((program, args = []) => {
    const command = args.join(" ");
    if (program === "lsof") return `n${checkout}`;
    if (program === "ps") return command.endsWith("pgid=") ? String(child.pid) : listener?.command ?? `node ${backendBundle(checkout).entry("a".repeat(64))}`;
    operations.push(`${program} ${program === "git" ? args.slice(8).join(" ") : command}`);
    if (program === "npm") {
      if (command === "run web:build" && head() === attempted.commit && failedBuilds.includes("attempted")) throw new Error("New dashboard build failed.");
      return "";
    }
    return git(program, args, command);
  });
  const publish = vi.fn(() => github.publish());
  return { attempted, before, operations, report, checkout, kill, workspace, publish, dashboardFetch, release: async () => {
      const production = productionRelease(report);
      try {
        await runRelease(false, {
          printPlan: () => {}, verifyPromotion: () => verifyTooling(github.verifyPromotion()),
          stopIdleDashboard: () => production.stopIdleDashboard(), publish, syncStaging: () => github.syncStaging(),
          deployAndRestartDashboard: () => production.deployAndRestartDashboard(github.target(), checkLookupSubject ?? (async () => ({ exitCode: 0, output: "" })), verifyTooling),
        });
      } finally { await production.close(); }
    } };
}
describe("production release launch", () => {
  it("recognizes the backend spawned by the checkout serve command", async () => {
    const home = temporaryHome();
    const root = resolve(import.meta.dirname, "../../..");
    const build = new ChildProcess();
    const { code, command, intercepted, backendArguments } = await captureCheckoutLauncher(home, root, {
      build,
      setForkResult: () => { vi.mocked(fork).mockReturnValueOnce(build); },
      interceptSpawn: handler => { vi.mocked(spawn).mockImplementationOnce(handler); },
    });
    expect(code).toBe(1);
    expect(vi.mocked(spawn).mock.results.at(-1)?.value).toBe(intercepted);
    expect(command).toContain("b".repeat(64));
    const entry = backendBundle(root).entry("b".repeat(64));
    expect(backendArguments).toEqual([entry]);
    expect(command).toBe(`${process.execPath} ${entry}`);
    const checkout = join(home, "Projects", "hr-relay-production");
    const listener = { home, command: command.replace(root, checkout) };
    const { release, operations } = failedRelease(true, { listener, generation: "b".repeat(64) });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
    expect(operations).toContain("stop dashboard");
  });
  it.each(["relay-backend.js other.js", "other.js", "../different"])("refuses the unexpected listener entry %s before opening a session", async entry => {
    const home = temporaryHome();
    const bundle = backendBundle(join(home, "Projects", "hr-relay-production"));
    const command = entry === "../different" ? bundle.entry("b".repeat(64)) : join(dirname(bundle.entry("a".repeat(64))), entry);
    const listener = { home, command: `node ${command}` };
    const { release } = failedRelease(true, { listener });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at dashboard startup.");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["build", "changed tooling", "retry build", "retry changed tooling", "retry without history", "unrelated prior checkout"])("keeps the target under the original lifetime lock after %s failure", async failure => {
    const checked = vi.fn<Parameters<ReturnType<typeof productionRelease>["deployAndRestartDashboard"]>[1]>(async () => ({ exitCode: 0, output: "" }));
    const buildFails = failure.endsWith("build");
    const failedBuilds: "attempted"[] = [];
    const proof = vi.fn<(tree: string) => void>();
    const { attempted, before, operations, release, report } = failedRelease(failure !== "retry without history", {
      checkLookupSubject: checked, verifyTooling: proof, failedBuilds, ...(failure === "unrelated prior checkout" ? { initialHead: "d".repeat(40) } : {}),
    });
    if (failure.startsWith("retry")) {
      await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
      expect(checked).toHaveBeenCalledOnce();
      checked.mockClear();
      report.mockClear();
      operations.length = 0;
    }
    if (buildFails) failedBuilds.push("attempted");
    else proof.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Changed tooling."); });
    await expect(release()).rejects.toThrow(buildFails ? /^New dashboard build failed\.$/u : /^Changed tooling\.$/u);
    expect(checked).not.toHaveBeenCalled();
    expect(operations.filter(operation => operation === "lock" || operation === "unlock")).toEqual(["lock", "unlock"]);
    expect(operations.indexOf("lock")).toBeLessThan(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`));
    expect(operations.slice(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`))).toEqual([
      `git switch --detach refs/tags/${attempted.tag}`, ...productionProofCommands(attempted.tag), "npm ci", "npm run web:build",
      ...(buildFails ? [] : [...productionProofCommands(attempted.tag), "bound backend build", ...productionProofCommands(attempted.tag)]),
      ...productionProofCommands(attempted.tag), "unlock",
    ]);
    expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
    expect(operations).not.toContain("start dashboard");
    expect(report).toHaveBeenCalledWith(`GitHub published release merge ${attempted.commit}. The production checkout remains at ${attempted.tag}. The dashboard is stopped.`);
  });
  it("refuses a published merge tree differing from staging before deploying", async () => {
    const { release, operations, report, publish } = failedRelease(true, { publishedTree: "2".repeat(40) });
    vi.clearAllMocks();
    await expect(release()).rejects.toThrow("GitHub main was merged, but its tree differs");
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
    expect(operations.some(command => /git (?:fetch|switch)|^npm |^(?:un)?lock$|^(?:start|stop) dashboard$/u.test(command))).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(quitProcesses.acquireProductionLauncherLock).not.toHaveBeenCalled();
    expect(acquireRuntimeLifetimeLock).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
  it("stops the dashboard and retains the target under stopped custody", async () => {
    const checkLookupSubject = vi.fn<Parameters<ReturnType<typeof productionRelease>["deployAndRestartDashboard"]>[1]>(async () => ({ exitCode: 0, output: "" }));
    const { attempted, before, operations, release, report } = failedRelease(true, {
      checkLookupSubject, failedBuilds: ["launcher"],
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
    await expect(release()).rejects.toThrow(/^The release backend build failed under launcher custody\.$/u);
    expect(quit).toHaveBeenCalledOnce();
    expect(verifyBackup).toHaveBeenCalledOnce();
    expect(checkLookupSubject).not.toHaveBeenCalled();
    expect(operations).not.toContain(`git rev-parse refs/tags/${before.tag}^{commit}`);
    expect(operations.filter(command => /dashboard$|^(?:un)?lock$|^git switch|^npm |^bound backend build$/u.test(command))).toEqual([
      "stop dashboard", "lock", `git switch --detach refs/tags/${attempted.tag}`, "npm ci", "npm run web:build",
      "bound backend build", "unlock",
    ]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub published release merge ${attempted.commit}. The production checkout remains at ${attempted.tag}. The dashboard is stopped.`);
  });
  it("checks the fixed subject under the release lock before spawning the dashboard", async () => {
    const lookup = vi.fn(async () => {});
    const checked = vi.fn();
    const { attempted, before, checkout, operations, release, report } = failedRelease(true, {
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
    expect(operations).toContain(`git switch --detach refs/tags/${attempted.tag}`);
    expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
    expect(operations).not.toContain("start dashboard");
    expect(lookup).not.toHaveBeenCalled();
    expect(report.mock.calls.flat().join("\n")).not.toContain(privateDiagnostic);
  });
  it("stops the dashboard at the verified target under stopped custody", async () => {
    const { attempted, operations, release, report } = failedRelease(true);
    vi.mocked(quitProcesses.acquireProductionLauncherLock).mockImplementation(() => syntheticLauncherLock(() => { operations.push("launcher unlock"); }));
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
    expect(operations.slice(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`))).toEqual([
      `git switch --detach refs/tags/${attempted.tag}`, ...productionProofCommands(attempted.tag), "npm ci", "npm run web:build", ...productionProofCommands(attempted.tag), "bound backend build",
      ...productionProofCommands(attempted.tag), ...productionProofCommands(attempted.tag), "unlock", "launcher unlock",
      "start dashboard", "relay-release-generation", "git rev-parse --abbrev-ref HEAD", "git rev-parse HEAD",
      `git rev-parse refs/tags/${attempted.tag}^{commit}`, ...productionProofCommands(attempted.tag), "stop dashboard", "lock",
      ...productionProofCommands(attempted.tag), "unlock",
    ]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub published release merge ${attempted.commit}. The production checkout remains at ${attempted.tag}. The dashboard is stopped.`);
  });
  it("leaves the dashboard stopped when there is no previous published tag", async () => {
    const { attempted, operations, release, report } = failedRelease(false);
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace.");
    expect(operations.filter(command => command.startsWith("git switch"))).toEqual([`git switch --detach refs/tags/${attempted.tag}`]);
    expect(operations.slice(operations.indexOf("start dashboard"))).toEqual(["start dashboard", "relay-release-generation", "git rev-parse --abbrev-ref HEAD", "git rev-parse HEAD",
      `git rev-parse refs/tags/${attempted.tag}^{commit}`, ...productionProofCommands(attempted.tag), "stop dashboard", "lock", ...productionProofCommands(attempted.tag), "unlock"]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub published release merge ${attempted.commit}. The production checkout remains at ${attempted.tag}. The dashboard is stopped.`);
  });
  it("reports unconfirmed recovery if a competing listener remains on the first release", async () => {
    const { attempted, operations, release, report } = failedRelease(false, { competingListener: true });
    await expect(release()).rejects.toThrow("Production dashboard smoke failed at workspace. Stopped forward recovery custody could not be confirmed.");
    expect(operations.filter(command => command.startsWith("git switch"))).toEqual([`git switch --detach refs/tags/${attempted.tag}`]);
    expect(operations.slice(-3)).toEqual(["stop dashboard", "lock", "unlock"]);
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("The dashboard is stopped."));
  });
  it.each([undefined, "SIGINT", "SIGTERM"] as const)("keeps the target stopped after lookup failure or %s", async signal => {
    const lookup = vi.fn(async () => {
      pause.mockImplementationOnce(async () => { operations.push("backup finished"); });
      if (signal === undefined) throw new Error(privateDiagnostic);
      const interrupt = process.listeners(signal).at(-1);
      if (interrupt === undefined) throw new Error("Missing release signal handler.");
      Reflect.apply(interrupt, process, [signal]);
      expect(operations.at(-1)).toBe("stop dashboard");
    });
    const { before, operations, release, report } = failedRelease(true, { postSmokeLookup: lookup });
    pending.mockImplementation(() => operations.at(-1) === "stop dashboard");
    await expect(release()).rejects.toThrow(signal === undefined ? "Production release lookup failed." : `smoke interrupted by ${signal}.`);
    expect(operations).toContain("backup finished");
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("smoke passed"));
    expect(lookup).toHaveBeenCalledOnce();
    expect(operations.filter(command => command.endsWith(" dashboard") || command.includes("smoke-complete"))).toEqual(["start dashboard", "stop dashboard"]);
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
  const { release, operations, before } = failedRelease(true, { postSmokeLookup: lookup });
  vi.spyOn(sessions, "openProductionSession").mockImplementationOnce(async () => ({
    profileId: active.profileId, epoch: active.epoch, proof: sessions.workspaceProof(active), query: vi.fn(),
    confirm: async () => { throw new Error(privateDiagnostic); },
  }));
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
function appliedQuit(verify: Awaited<ReturnType<typeof sessions.quitIdleDashboard>>) {
  vi.mocked(spawnSync).mockReturnValueOnce({ status: 0, stdout: "4321", stderr: "" } as ReturnType<typeof spawnSync>);
  vi.spyOn(sessions, "quitIdleDashboard").mockResolvedValueOnce(verify);
}
it.each(["missing backup", "lost applied reply"])("blocks running and stopped retries after %s", async failure => {
  const { release, operations, report, workspace, publish } = failedRelease(true);
  const lostReply = failure === "lost applied reply", { intent, received, listener, original } = syntheticProductionQuit(workspace, lostReply);
  const message: unknown = expect.stringContaining(lostReply ? "lacks a proved outcome" : "Could not verify the shutdown backup");
  await expect(release()).rejects.toMatchObject({ name: "ProductionQuitHoldError", message });
  expect(operations.filter(step => step === "lock" || step === "unlock")).toEqual(lostReply ? [] : ["lock", "unlock"]);
  expect(received).toHaveBeenCalledOnce();
  expect(readFileSync(intent)).toEqual(original());
  for (const running of [true, false]) {
    listener(running);
    vi.mocked(spawnSync).mockClear();
    await expect(release()).rejects.toThrow("outstanding release quit");
    expect(spawnSync).not.toHaveBeenCalled();
    expect(readFileSync(intent)).toEqual(original());
  }
  expect(received).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
});
it.each([false, true])("publishes and completes lookup for a verified stopped dashboard without issuing a quit with real debt %s", async realDebt => {
  const lookup = vi.fn(async () => { operations.push("lookup complete"); });
  const { attempted, release, operations, report, publish, dashboardFetch, workspace } = failedRelease(true, { postSmokeLookup: lookup });
  if (realDebt) await holdSyntheticShutdown(workspace, pending, pause, () => {
    expect({ locked: operations.includes("lock"), published: publish.mock.calls.length }).toEqual({ locked: false, published: 0 });
  });
  dashboardFetch.mockImplementation((url, init) => { operations.push(url);
    return productionFetch(url, init); });
  await release();
  expect(publish).toHaveBeenCalledOnce();
  expect(pending.mock.invocationCallOrder.at(-1)).toBeLessThan(publish.mock.invocationCallOrder[0]);
  expect(operations.indexOf("lock")).toBeLessThan(operations.indexOf("start dashboard"));
  expect(dashboardFetch.mock.calls.every(([url]) => /\/(environment|profile\/state)$/u.test(url))).toBe(true);
  expect(lookup).toHaveBeenCalledOnce();
  expect(operations.slice(operations.indexOf("lookup complete") + 1)).toEqual([sessions.productionOrigin + sessions.statePath,
    ...productionProofCommands(attempted.tag), "relay-release-smoke-complete", "relay-release-smoke-acknowledged", "release launcher"]);
  expect(report).toHaveBeenLastCalledWith("The production dashboard is ready.");
});
it("releases a raced lock and verifies this quit before publishing and running lookup once", async () => {
  const lookup = vi.fn(async () => {});
  const { release, operations, report, publish } = failedRelease(true, { postSmokeLookup: lookup });
  const verify = vi.fn(async (assertStopped: () => void) => {
    assertStopped();
    expect(operations.slice(-3)).toEqual(["lock", "unlock", "lock"]);
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
    operations.push("verified");
  });
  appliedQuit(verify);
  pending.mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(true);
  pause.mockImplementationOnce(async () => { expect(operations.at(-1)).toBe("unlock"); });
  await release();
  expect(pause.mock.calls.map(([ms]) => ms)).toEqual([1000, 1000, 5000]);
  expect(operations).toContain("verified");
  expect(verify.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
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
it.each(["publication", "recovery", "held recovery", "abandoned stage"])("refuses invalid pending evidence before %s", async phase => {
  const { release, operations, report, before, checkout, workspace: releaseWorkspace, publish } = failedRelease(true, {
    ...(phase === "held recovery" ? { failedBuilds: ["attempted"] as const } : {}),
  });
  const stage = phase === "abandoned stage", workspace = stage ? releaseWorkspace : join(checkout, "synthetic-workspace");
  const root = join(workspace, rebuildRuntimeIsolation.stateRoot);
  const retained = stage ? syntheticAbandonedShutdownStage(workspace) : undefined;
  if (!stage) { mkdirSync(dirname(root), { recursive: true }); writeFileSync(root, "invalid parent"); }
  const actual = await vi.importActual<typeof import("../../../src/backend/storage/maintenance/shutdown-markers.js")>("../../../src/backend/storage/maintenance/shutdown-markers.js");
  pending.mockImplementation(() => (stage || phase === "publication" || operations.some(command => command.startsWith("git switch"))) && actual.shutdownBackupPendingBeforeLock(workspace));
  if (stage) pause.mockRejectedValue(new Error("Unexpected wait with abandoned shutdown marker"));
  await expect(release()).rejects.toThrow(stage ? /stopped-upgrade-required/u
    : phase === "publication" ? /ENOTDIR/u : /Stopped forward recovery custody could not be confirmed/u);
  if (retained !== undefined) expect({ acquired: operations.includes("lock"), sleeps: pause.mock.calls.length, published: publish.mock.calls.length,
    evidence: readFileSync(retained, "utf8") }).toEqual({ acquired: true, sleeps: 0, published: 0, evidence: "synthetic interrupted publication" });
  expect(operations).not.toContain(`git switch --detach refs/tags/${before.tag}`);
  if (phase === "publication") {
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("Published "));
    expect(operations.some(command => command.startsWith("git switch"))).toBe(false);
  }
});
