import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { githubRelease, remote, repository } from "../../../scripts/release/github.js";
import { productionRelease } from "../../../scripts/release/production.js";
import { probeCheckoutBrowser, probeProductionDashboard } from "../../../scripts/release/production-smoke.js";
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

/** A production checkout with its own install, separate from the tooling checkout running the release. */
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

function failedRelease(previous: boolean, { postSmokeLookup, competingListener = false }: {
  postSmokeLookup?: () => Promise<void>;
  competingListener?: boolean;
} = {}) {
  const home = temporary();
  const checkout = join(home, "Projects", "hr-relay");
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
    expect([program, ...(args ?? [])]).toEqual(["npm", "run", "dashboard:prod"]);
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
    if (program === "ps") return command.endsWith("pgid=") ? String(child.pid) : "scripts/dev/secure-env-bootstrap.ts cli dashboard --prod";
    operations.push(`${program} ${command}`.replace(` -C ${checkout}`, ""));
    if (program === "npm") return "";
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
    attempted, before, operations, report,
    release: async () => {
      try {
        await runRelease(false, {
          printPlan: () => {},
          verifyPromotion: () => github.verifyPromotion(),
          stopIdleDashboard: () => production.stopIdleDashboard(),
          publish: () => github.publish(),
          syncStaging: () => github.syncStaging(),
          deploy: () => production.deploy(github.target()),
          restartDashboard: () => production.restartDashboard(github.target(), postSmokeLookup),
        });
      } finally {
        await production.close();
      }
    },
  };
}

describe("failed production release", () => {
  it("stops the dashboard and rebuilds the previous published tag under stopped custody", async () => {
    const { attempted, before, operations, release, report } = failedRelease(true);

    await expect(release()).rejects.toThrow("Production dashboard smoke failed at sign-in route.");

    expect(operations.slice(operations.indexOf("start dashboard"))).toEqual([
      "start dashboard", "git rev-parse --abbrev-ref HEAD", "git rev-parse HEAD",
      `git rev-parse refs/tags/${attempted.tag}^{commit}`, "stop dashboard", "lock",
      "git rev-parse --show-toplevel", "git remote get-url origin", "git status --porcelain --untracked-files=all",
      `git fetch origin refs/tags/${before.tag}:refs/tags/${before.tag}`, `git rev-parse refs/tags/${before.tag}^{commit}`,
      `git switch --detach refs/tags/${before.tag}`, "npm ci", "npm run web:build", "unlock",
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
