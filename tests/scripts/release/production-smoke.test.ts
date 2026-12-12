import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { StartCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { githubRelease, remote, repository } from "../../../scripts/release/github.js";
import { productionRelease } from "../../../scripts/release/production.js";
import { probeCheckoutBrowser, probeProductionDashboard, probeProductionPersonLookup, ProductionSmokeError } from "../../../scripts/release/production-smoke.js";
import { runRelease } from "../../../scripts/release/release.js";

const chromium = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("playwright", () => ({ chromium }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(), spawn: vi.fn(), spawnSync: vi.fn(),
}));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: vi.fn(),
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(),
  acquireRuntimeLifetimeLock: vi.fn(),
}));

const origin = "http://127.0.0.1:3938";
const signIn = `${origin}/?onboarding=login`;
const target = { tag: "v2026.11.30", commit: "a".repeat(40) };
const tooling = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const privateDiagnostic = "private\ndiagnostic";
const temporaries: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-smoke-test-"));
  temporaries.push(directory);
  return directory;
}

function releaseCheckout(output: string, status = 0, checkout = temporary()): string {
  const bin = join(checkout, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const tsx = join(bin, "tsx");
  writeFileSync(tsx, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "${join(checkout, "invocation")}"\nprintf '${output.replaceAll("\n", "\\n")}'\nexit ${String(status)}\n`);
  chmodSync(tsx, 0o755);
  return checkout;
}

function production(checkout = releaseCheckout("passed\n"), gitOverrides: ReadonlyMap<string, string> = new Map()) {
  const report = vi.fn();
  const input = {
    checkout, origin, target,
    waitForSignedOut: vi.fn(async () => "4321"),
    assertListener: vi.fn(),
    git: vi.fn((...args: string[]) => {
      const command = args.join(" ");
      const override = gitOverrides.get(command);
      if (override !== undefined) return override;
      if (command === "rev-parse --abbrev-ref HEAD") return "HEAD";
      if (command === "rev-parse HEAD" || command === `rev-parse refs/tags/${target.tag}^{commit}`) return target.commit;
      throw new Error("Unexpected Git command");
    }),
    stop: vi.fn(async () => {}),
  };
  return { input, report };
}

function browser() {
  const heading = vi.fn(async () => {});
  const getByRole = vi.fn(() => ({ waitFor: heading }));
  const goto = vi.fn(async (): Promise<{ ok: () => boolean; url: () => string }> => ({ ok: () => true, url: () => signIn }));
  const context = {
    route: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ goto, getByRole })),
  };
  const instance = {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => {}),
  };
  chromium.launch.mockReset().mockResolvedValue(instance);
  return { instance, goto, getByRole, heading };
}

describe("production dashboard smoke", () => {
  it("refuses blocked lookup test data before startup or the checkout browser probe", async () => {
    const { input, report } = production();
    const checkLookupSubject = vi.fn(async () => ({ exitCode: 1 as const, output: privateDiagnostic }));

    await expect(probeProductionDashboard({ ...input, checkLookupSubject }, report))
      .rejects.toThrow(/^Production dashboard smoke failed at Person Lookup test-data check\.$/u);
    expect(checkLookupSubject).toHaveBeenCalledOnce();
    expect(input.waitForSignedOut).not.toHaveBeenCalled();
    expect(() => readFileSync(join(input.checkout, "invocation"))).toThrow();
    expect(report).not.toHaveBeenCalled();
  });

  it("passes when the release checkout's own install probes the owned signed-out dashboard", async () => {
    const { input, report } = production();

    await probeProductionDashboard(input, report);

    expect(readFileSync(join(input.checkout, "invocation"), "utf8"))
      .toBe([input.checkout, join(input.checkout, "scripts", "release", "production-smoke.ts"), origin, ""].join("\n"));
    expect(input.assertListener).toHaveBeenCalledExactlyOnceWith("4321");
    expect(input.assertListener).toHaveBeenCalledBefore(report);
    expect(report).toHaveBeenCalledExactlyOnceWith("Production dashboard smoke passed (no updater in this build).");
    expect(input.stop).not.toHaveBeenCalled();
  });

  it("fails instead of probing with the tooling checkout when the release checkout has no install", async () => {
    const checkout = temporary();
    const { input, report } = production(checkout);

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at release checkout probe\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("waits for shutdown after signed-out startup fails and suppresses the raw diagnostic", async () => {
    const { input, report } = production();
    const shutdown = Promise.withResolvers<void>();
    input.waitForSignedOut.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockReturnValue(shutdown.promise);

    const failure = expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at signed-out startup\.$/u);
    await vi.waitFor(() => expect(input.stop).toHaveBeenCalledOnce());
    expect(report).not.toHaveBeenCalled();
    shutdown.resolve();
    await failure;
  });

  it.each([
    ["attached HEAD", "rev-parse --abbrev-ref HEAD", "main"],
    ["HEAD at a different commit", "rev-parse HEAD", "b".repeat(40)],
    ["a tag at a different commit", `rev-parse refs/tags/${target.tag}^{commit}`, "b".repeat(40)],
  ])("stops the dashboard for %s", async (_problem, command, answer) => {
    const checkout = releaseCheckout("passed\n");
    const { input, report } = production(checkout, new Map([[command, answer]]));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow("failed at release checkout.");
    expect(input.stop).toHaveBeenCalledOnce();
    expect(() => readFileSync(join(checkout, "invocation"))).toThrow();
    expect(report).not.toHaveBeenCalled();
  });

  it.each(["Fast Duo files", "full Chromium launch", "sign-in route", "full Chromium shutdown"])("stops the dashboard when the release checkout fails at %s", async (check) => {
    const { input, report } = production(releaseCheckout(`failed: ${check}\n`, 1));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(new RegExp(`^Production dashboard smoke failed at ${check}\\.$`, "u"));
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    { problem: "exits non-zero after claiming a pass", output: "passed\n", status: 1 },
    { problem: "prints an unknown verdict", output: `${privateDiagnostic}\n`, status: 0 },
  ])("stops the dashboard when the release checkout probe $problem", async ({ output, status }) => {
    const { input, report } = production(releaseCheckout(output, status));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at release checkout probe\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("stops the spawned dashboard if its listener changes during the smoke", async () => {
    const { input, report } = production();
    input.assertListener.mockImplementation(() => { throw new Error(privateDiagnostic); });

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at spawned listener\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed shutdown without exposing its diagnostic", async () => {
    const { input, report } = production();
    input.waitForSignedOut.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at signed-out startup\. Dashboard shutdown could not be confirmed\.$/u);
    expect(report).not.toHaveBeenCalled();
  });
});

describe("production Person Lookup", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const planId = "22222222-2222-4222-8222-222222222222";
  const zeroCounts = { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 };
  const absent = { state: "absent", reason: "seeded fixture" };
  const finished = {
    runId, workflowId: "person-lookup", state: "terminal", outcome: { state: "present", value: "done" },
    dryRun: false, writeSafetyCounts: zeroCounts,
    traceId: "pl-123456-1111", attempt: 1, resolvedInstance: {}, omittedSteps: [], timeline: [],
    reuse: [], subjectBindings: [], failure: absent, lastSuccessfulAction: absent, openGate: absent,
    openDependency: absent, commandHistory: absent, notifications: absent, writes: [], receipt: absent, nextSafeAction: "None.",
  };

  function dashboard(explain: unknown) {
    const fingerprint = "a".repeat(64);
    const plan = {
      workflowId: "person-lookup", wireVersion: 1, startPlanId: planId, expectedVersion: 1,
      expiresAt: "2026-12-02T16:40:00.000Z", dryRun: false, priority: "interactive", plannedBy: "local-operator",
      configSnapshotId: planId, refused: [], planned: [{ logicalKey: "item", title: "Protected test subject", matchKey: "protected-input" }],
      fingerprints: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint,
        canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint },
    };
    return vi.fn(async (path: string, body?: string) => {
      if (path === "/api/v1/start-plans") {
        expect(JSON.parse(body ?? "")).toEqual({ workflowId: "person-lookup", testSubject: "person-lookup-canary", submissions: [{}], dryRun: false });
        return Response.json(plan);
      }
      if (path === "/api/v1/commands") {
        const command = StartCommandRequestSchema.parse(JSON.parse(body ?? ""));
        expect(command.target).toEqual({ workflowId: "person-lookup", startPlanId: planId, expectedVersion: 1 });
        expect(command.payload).toEqual(plan.fingerprints);
        return Response.json({ commandId: command.commandId, state: "applied", affectedTargets: [{ family: "run", runId }] });
      }
      expect(path).toBe(`/api/v1/runs/${runId}/explain`);
      return Response.json(explain);
    });
  }

  it("starts one ordinary lookup and passes its terminal run with zero writes", async () => {
    const query = dashboard(finished);

    await expect(probeProductionPersonLookup(query)).resolves.toBeUndefined();
    expect(query.mock.calls.map(([path]) => path))
      .toEqual(["/api/v1/start-plans", "/api/v1/commands", `/api/v1/runs/${runId}/explain`]);
  });

  it.each(Object.keys(zeroCounts))("fails a finished lookup with a nonzero %s count", async (key) => {
    const query = dashboard({ ...finished, writeSafetyCounts: { ...zeroCounts, [key]: 1 } });
    await expect(probeProductionPersonLookup(query)).rejects.toThrow("failed at Person Lookup write safety.");
  });

  it.each([
    ["wrong workflow", { workflowId: "work-study" }],
    ["wrong run", { runId: planId }],
    ["dry-run mode", { dryRun: true }],
  ])("refuses an explain view for the %s", async (_case, change) => {
    await expect(probeProductionPersonLookup(dashboard({ ...finished, ...change })))
      .rejects.toThrow("failed at Person Lookup run evidence.");
  });

  it("rejects a terminal failure even when it contains no writes", async () => {
    const query = dashboard({ ...finished, outcome: { state: "present", value: "failed" } });
    await expect(probeProductionPersonLookup(query)).rejects.toThrow("failed at Person Lookup terminal outcome.");
  });
});

function failedRelease(previous: boolean, { postSmokeLookup, checkLookupSubject, competingListener = false, failedBuilds = [] }: {
  postSmokeLookup?: () => Promise<void>;
  checkLookupSubject?: Parameters<ReturnType<typeof productionRelease>["deployAndRestartDashboard"]>[2];
  competingListener?: boolean;
  failedBuilds?: readonly ("attempted" | "previous")[];
} = {}) {
  const home = temporary();
  const checkout = join(home, "Projects", "hr-relay-production");
  if (postSmokeLookup === undefined) releaseCheckout("failed: sign-in route\n", 1, checkout);
  else releaseCheckout("passed\n", 0, checkout);
  const before = { tag: `${target.tag}.2`, commit: "b".repeat(40) };
  const attempted = { tag: `${target.tag}.10`, commit: target.commit };
  const draft = { tag: `${target.tag}.9`, commit: "c".repeat(40) };
  const later = { tag: `${target.tag}.11`, commit: "f".repeat(40) };
  const other = { tag: target.tag, commit: "d".repeat(40) };
  const commits = new Map([attempted, draft, later, ...(previous ? [other, before] : [])].map(({ tag, commit }) => [`refs/tags/${tag}`, commit]));
  const tags = [...commits].map(([ref, commit]) => `${commit}\t${ref}`).join("\n");
  const releases = [`${attempted.tag}\tfalse`, `${draft.tag}\ttrue`, `${later.tag}\tfalse`,
    ...(previous ? [`${other.tag}\tfalse`, `${before.tag}\tfalse`] : [])].join("\n");
  const report = vi.fn<(message: string) => void>();
  const operations: string[] = [];
  const child = Object.assign(new EventEmitter(), { pid: 4321, exitCode: null, signalCode: null, unref: vi.fn() });
  let running = false;
  let head: string | undefined;
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ state: "signed-out" })));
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
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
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
    if (program === "ps") return command.endsWith("pgid=") ? String(child.pid) : `node ${join(checkout, "dist", "backend", "a".repeat(64), "relay-backend.js")}`;
    operations.push(`${program} ${command}`.replace(` -C ${checkout}`, ""));
    if (program === "npm") {
      if (command === "run web:build") {
        if (head === attempted.commit && failedBuilds.includes("attempted")) throw new Error("New dashboard build failed.");
        if (head === before.commit && failedBuilds.includes("previous")) throw new Error("Previous dashboard build failed.");
      }
      return "";
    }
    if (command === `-C ${checkout} rev-parse --show-toplevel`) return checkout;
    if (command.endsWith("remote get-url origin")) return remote;
    if (command.endsWith("status --porcelain --untracked-files=all")) return "";
    if (command.endsWith("rev-parse --abbrev-ref HEAD")) return "HEAD";
    if (command.endsWith("rev-parse HEAD")) return head ?? "";
    if (args[2] === "fetch") return "";
    if (args[2] === "switch" && args[3] === "--detach") {
      head = commits.get(args[4]);
      return "";
    }
    if (args[2] === "rev-parse") return commits.get(args[3].replace(/\^\{commit\}$/u, "")) ?? "";
    throw new Error(`Unexpected command: ${program} ${command}`);
  });
  const api = `repos/${repository}`;
  const run = (program: string, args: string[]) => {
    operations.push(`${program} ${args.join(" ")}`);
    if (program === "git" && args[0] === "ls-remote") return tags;
    if (program === "gh") {
      const staging = "e".repeat(40);
      if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "production", bucket: "pass" }]);
      if (args[0] === "api" && args[1] === `${api}/pulls/42`) return JSON.stringify({
        head: { ref: "staging", sha: staging, repo: { full_name: repository } },
        base: { ref: "main", sha: attempted.commit, repo: { full_name: repository } },
        state: "closed", draft: false, merged: true, merge_commit_sha: attempted.commit, mergeable_state: "clean",
      });
      if (args[1] === `${api}/branches/main`) return JSON.stringify({ commit: { sha: attempted.commit } });
      if (args[1] === `${api}/commits/${attempted.commit}`) return JSON.stringify({ parents: [{ sha: before.commit }, { sha: staging }] });
      if (args[1] === `${api}/releases`) return releases;
      if (args[1] === `${api}/compare/staging...${attempted.commit}`) return JSON.stringify({ ahead_by: 0 });
    }
    throw new Error(`Unexpected command: ${program} ${args.join(" ")}`);
  };
  const github = githubRelease("42", run, report);
  const production = productionRelease(report);
  return {
    attempted, before, operations, report, checkout,
    release: async () => {
      try {
        await runRelease(false, {
          printPlan: () => {},
          verifyPromotion: () => github.verifyPromotion(),
          stopIdleDashboard: () => production.stopIdleDashboard(),
          publish: () => github.publish(),
          syncStaging: () => github.syncStaging(),
          deployAndRestartDashboard: () => production.deployAndRestartDashboard(github.target(), postSmokeLookup, checkLookupSubject),
        });
      } finally {
        await production.close();
      }
    },
  };
}

it.each(["missing", "non-repository", "wrong origin"])("refuses a %s production worktree before looking for a listener", async scenario => {
  const home = temporary();
  const checkout = join(home, "Projects", "hr-relay-production");
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  vi.mocked(homedir).mockReturnValue(home);
  vi.mocked(spawnSync).mockClear();
  if (scenario !== "missing") mkdirSync(checkout, { recursive: true });
  vi.mocked(execFileSync).mockImplementation((_program, args = []) => {
    if (scenario === "non-repository") throw new Error("Not a Git repository");
    return args.includes("--show-toplevel") ? checkout : "different origin";
  });
  await expect(productionRelease(vi.fn()).stopIdleDashboard()).rejects.toMatchObject({
    name: "ProductionCheckoutError", message: expect.stringContaining(checkout),
  });
  expect(spawnSync).not.toHaveBeenCalled();
});

describe("failed production release", () => {
  it("rebuilds the previous verified tag under the original lifetime lock when the new build fails", async () => {
    const { attempted, before, operations, release, report } = failedRelease(true, { failedBuilds: ["attempted"] });

    await expect(release()).rejects.toThrow(/^New dashboard build failed\.$/u);

    expect(operations.filter(operation => operation === "lock" || operation === "unlock")).toEqual(["lock", "unlock"]);
    expect(operations.indexOf("lock")).toBeLessThan(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`));
    expect(operations.slice(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`))).toEqual([
      `git switch --detach refs/tags/${attempted.tag}`, "npm ci", "npm run web:build",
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
    expect(operations.filter(operation => operation === "lock" || operation === "unlock")).toEqual(["lock", "unlock"]);
    expect(operations).toContain(`git switch --detach refs/tags/${before.tag}`);
    expect(operations).not.toContain("start dashboard");
    expect(lookup).not.toHaveBeenCalled();
    expect(report.mock.calls.flat().join("\n")).not.toContain(privateDiagnostic);
  });

  it("stops the dashboard and rebuilds the previous published tag under stopped custody", async () => {
    const { attempted, before, operations, release, report } = failedRelease(true);

    await expect(release()).rejects.toThrow("Production dashboard smoke failed at sign-in route.");

    expect(operations.slice(operations.indexOf(`git switch --detach refs/tags/${attempted.tag}`))).toEqual([
      `git switch --detach refs/tags/${attempted.tag}`, "npm ci", "npm run web:build", "npm run build:backend", "unlock",
      "start dashboard", "git rev-parse --abbrev-ref HEAD", "git rev-parse HEAD",
      `git rev-parse refs/tags/${attempted.tag}^{commit}`, "stop dashboard", "lock",
      "git rev-parse --show-toplevel", "git remote get-url origin", "git status --porcelain --untracked-files=all",
      `git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/${before.tag}:refs/tags/${before.tag}`, `git rev-parse refs/tags/${before.tag}^{commit}`,
      `git switch --detach refs/tags/${before.tag}`, "npm ci", "npm run web:build", "npm run build:backend", "unlock",
    ]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub main remains at the new merge ${attempted.commit}. The production checkout is at ${before.tag}. The dashboard is stopped.`);
  });

  it("leaves the dashboard stopped when there is no previous published tag", async () => {
    const { attempted, operations, release, report } = failedRelease(false);

    await expect(release()).rejects.toThrow("Production dashboard smoke failed at sign-in route.");

    expect(operations.filter(command => command.startsWith("git switch"))).toEqual([`git switch --detach refs/tags/${attempted.tag}`]);
    expect(operations.slice(-3)).toEqual(["stop dashboard", "lock", "unlock"]);
    expect(operations.some(command => /^(git (push|revert)|gh workflow run)\b/u.test(command))).toBe(false);
    expect(report).toHaveBeenCalledWith(`GitHub main remains at the new merge ${attempted.commit}. No previous release tag was found. The dashboard is stopped.`);
  });

  it("reports unconfirmed rollback if a competing listener remains on the first release", async () => {
    const { attempted, operations, release, report } = failedRelease(false, { competingListener: true });

    await expect(release()).rejects.toThrow("Production dashboard smoke failed at sign-in route. Local rollback could not be confirmed.");

    expect(operations.filter(command => command.startsWith("git switch"))).toEqual([`git switch --detach refs/tags/${attempted.tag}`]);
    expect(operations.slice(-3)).toEqual(["stop dashboard", "lock", "unlock"]);
    expect(report).not.toHaveBeenCalledWith(expect.stringContaining("The dashboard is stopped."));
  });

  it("uses the same rollback when the lookup fails after smoke passes", async () => {
    const lookup = vi.fn(async () => { throw new Error(privateDiagnostic); });
    const { before, operations, release, report } = failedRelease(true, { postSmokeLookup: lookup });

    await expect(release()).rejects.toThrow(/^Production release lookup failed\.$/u);

    const smoke = report.mock.calls.findIndex(([message]) => message.startsWith("Production dashboard smoke passed"));
    expect(smoke).toBeGreaterThanOrEqual(0);
    expect(report.mock.invocationCallOrder[smoke]).toBeLessThan(lookup.mock.invocationCallOrder[0]);
    expect(lookup).toHaveBeenCalledOnce();
    expect(operations.filter(command => command.endsWith(" dashboard"))).toEqual(["start dashboard", "stop dashboard"]);
    expect(operations).toContain(`git switch --detach refs/tags/${before.tag}`);
    expect(report).not.toHaveBeenCalledWith("The production dashboard is ready for sign-in.");
  });

  it("keeps the safe lookup check name when rolling back", async () => {
    const lookup = async () => { throw new ProductionSmokeError("Person Lookup write safety"); };
    const { before, operations, release } = failedRelease(true, { postSmokeLookup: lookup });
    await expect(release()).rejects.toThrow(/^Production dashboard smoke failed at Person Lookup write safety\.$/u);
    expect(operations).toContain(`git switch --detach refs/tags/${before.tag}`);
  });
});

describe("release checkout browser probe", () => {
  it("stages Fast Duo files, then renders the sign-in route in full Chromium", async () => {
    const { instance, goto, getByRole, heading } = browser();

    await probeCheckoutBrowser(tooling, origin);

    expect(chromium.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "chromium", headless: true }));
    expect(goto).toHaveBeenCalledExactlyOnceWith(signIn, expect.anything());
    expect(getByRole).toHaveBeenCalledExactlyOnceWith("heading", { name: "Log in to Relay", exact: true });
    expect(heading).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "visible" }));
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it.each(["workflow-manifest.json", "relay-manifest.json"])("fails at Fast Duo files when %s is missing", async (manifest) => {
    browser();
    const incomplete = temporary();
    cpSync(join(tooling, "fast-duo"), join(incomplete, "fast-duo"), {
      recursive: true,
      filter: source => basename(source) !== "node_modules" && basename(source) !== manifest,
    });

    await expect(probeCheckoutBrowser(incomplete, origin)).rejects.toThrow(/^Production dashboard smoke failed at Fast Duo files\.$/u);
    expect(chromium.launch).not.toHaveBeenCalled();
  });

  it("fails if full Chromium cannot launch", async () => {
    browser();
    chromium.launch.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium launch\.$/u);
  });

  it.each([
    { problem: "returns an error", ok: false, url: signIn },
    { problem: "redirects elsewhere", ok: true, url: `${origin}/` },
  ])("closes Chromium if the sign-in route $problem", async ({ ok, url }) => {
    const { instance, goto, heading } = browser();
    goto.mockResolvedValue({ ok: () => ok, url: () => url });

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at sign-in route\.$/u);
    expect(heading).not.toHaveBeenCalled();
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it("fails if the page loads without the visible sign-in heading", async () => {
    const { instance, heading } = browser();
    heading.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at sign-in route\.$/u);
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it("fails if Chromium cannot shut down", async () => {
    const { instance } = browser();
    instance.close.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium shutdown\.$/u);
  });
});
