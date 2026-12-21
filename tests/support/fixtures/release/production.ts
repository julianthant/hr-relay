import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { runRelayCommand } from "../../../../scripts/dev/relay.js";
import { backendBundle, startRelayFromCheckout, watchReleaseController } from "../../../../scripts/dev/relay-start.js";
import * as identity from "../../../../src/backend/storage/admission/process-identity.js";
import { acquireRuntimeLifetimeLock, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { ApplicationCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { githubRelease, remote, repository } from "../../../../scripts/release/github.js";
import * as quitProcesses from "../../../../scripts/release/production-processes.js";
import { mockedChildProcesses } from "../../helpers/owned-child.js";
import { syntheticLauncherLock } from "./launcher-build.js";

export function installCheckout(checkout: string, output: string, status = 0): string {
  const bin = join(checkout, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const tsx = join(bin, "tsx");
  writeFileSync(tsx, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "${join(checkout, "invocation")}"\nprintf '${output.replaceAll("\n", "\\n")}'\nexit ${String(status)}\n`);
  chmodSync(tsx, 0o755);
  return checkout;
}

export const activeProductionWorkspace = { state: "active", profileId: "11111111-1111-4111-8111-111111111111", epoch: 1, duoState: "ready" };

export async function productionFetch(url: string, init: RequestInit) {
  if (url.endsWith("/environment")) return Response.json({ kind: "installed", profile: "production" });
  if (!url.endsWith("/profile/state")) throw new Error("Unexpected dashboard request");
  const session = new Headers(init.headers).get("x-relay-session");
  return Response.json(activeProductionWorkspace, session === null ? { headers: { "x-relay-session": "active." + "a".repeat(64) } } : {});
}

const target = { tag: "v2026.11.30", commit: "a".repeat(40) };

function assertCheckoutGitInvocation(program: string, args: readonly string[], checkout: string) {
  if (program !== "git") throw new Error("Expected Git proof.");
  expect(args.slice(0, 8)).toEqual([
    "--no-replace-objects", "--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
  ]);
}

function checkoutGit(checkout: string, commits: Map<string, string>, target: { commit: string; tree: string }, initialHead: string) {
  let head = initialHead;
  const git = (program: string, args: readonly string[], command: string) => {
    assertCheckoutGitInvocation(program, args, checkout);
    const [verb, ...parameters] = args.slice(8);
    switch (parameters.join(" ")) {
      case "--show-toplevel": return checkout;
      case "get-url origin": return remote;
      case "--porcelain=v1 --untracked-files=all --ignore-submodules=none":
      case "-v": return "";
      case "--verify HEAD^{tree}": return head === target.commit ? target.tree : "b".repeat(40);
      case "--abbrev-ref HEAD": return "HEAD";
      case "HEAD": return head;
      case "--verify refs/remotes/origin/main": return target.commit;
    }
    if (verb === "fetch") return "";
    if (verb === "switch") {
      expect(parameters[0]).toBe("--detach");
      head = commits.get(parameters[1]) ?? "";
      return "";
    }
    if (verb === "rev-parse") return commits.get(parameters[0].replace(/\^\{commit\}$/u, "")) ?? "";
    throw new Error(`Unexpected command: ${program} ${command}`);
  };
  return { git, head: () => head };
}

export function releaseRepository(
  checkout: string, previous: boolean, operations: string[],
  { report, publishedTree = "1".repeat(40), initialHead }: { report: (message: string) => void; publishedTree?: string; initialHead?: string },
) {
  const before = { tag: `${target.tag}.2`, commit: "b".repeat(40) };
  const attempted = { tag: `${target.tag}.10`, commit: target.commit };
  const draft = { tag: `${target.tag}.9`, commit: "c".repeat(40) };
  const later = { tag: `${target.tag}.11`, commit: "f".repeat(40) };
  const other = { tag: target.tag, commit: "d".repeat(40) };
  const commits = new Map([attempted, draft, later, ...(previous ? [other, before] : [])].map(({ tag, commit }) => [`refs/tags/${tag}`, commit]));
  const tags = [...commits].map(([ref, commit]) => `${commit}\t${ref}`).join("\n");
  const releases = [`${attempted.tag}\tfalse`, `${draft.tag}\ttrue`, `${later.tag}\tfalse`,
    ...(previous ? [`${other.tag}\tfalse`, `${before.tag}\tfalse`] : [])].join("\n");
  const checkoutRepository = checkoutGit(checkout, commits, { commit: attempted.commit, tree: publishedTree }, initialHead ?? before.commit);
  const api = `repos/${repository}`;
  const run = (program: string, args: string[]) => {
    operations.push(`${program} ${args.join(" ")}`);
    if (program === "git" && args[0] === "ls-remote") return tags;
    if (program === "gh") {
      const staging = "e".repeat(40);
      if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "production", bucket: "pass" }, { name: "codeql", bucket: "pass" }]);
      if (args[0] === "api" && args[1] === `${api}/pulls/42`) return JSON.stringify({
        head: { ref: "staging", sha: staging, repo: { full_name: repository } },
        base: { ref: "main", sha: attempted.commit, repo: { full_name: repository } },
        state: "closed", draft: false, merged: true, merge_commit_sha: attempted.commit, mergeable_state: "clean",
      });
      if (args[1] === `${api}/branches/main`) return JSON.stringify({ commit: { sha: attempted.commit } });
      if (args[1] === `${api}/commits/${staging}`) return JSON.stringify({ sha: staging, commit: { tree: { sha: "1".repeat(40) } } });
      if (args[1] === `${api}/commits/${attempted.commit}`) return JSON.stringify({ sha: attempted.commit, commit: { tree: { sha: publishedTree } }, parents: [{ sha: before.commit }, { sha: staging }] });
      if (args[1] === `${api}/releases`) return releases;
      if (args[1] === `${api}/compare/staging...${attempted.commit}`) return JSON.stringify({ ahead_by: 0 });
    }
    throw new Error(`Unexpected command: ${program} ${args.join(" ")}`);
  };
  const github = githubRelease("42", run, report);
  return { github, ...checkoutRepository, before, attempted };
}

export const productionProofCommands = (tag: string) => [
  "git rev-parse --show-toplevel", "git remote get-url origin", "git rev-parse --show-toplevel",
  "git rev-parse --verify HEAD^{tree}", "git status --porcelain=v1 --untracked-files=all --ignore-submodules=none",
  "git ls-files -v", "git rev-parse --abbrev-ref HEAD", "git rev-parse HEAD", `git rev-parse refs/tags/${tag}^{commit}`,
];

export async function captureCheckoutLauncher(home: string, root: string, { build, setForkResult, interceptSpawn }: {
  build: EventEmitter;
  setForkResult: () => void;
  interceptSpawn: (handler: (program: string, args?: readonly string[]) => never) => void;
}) {
  vi.spyOn(identity, "observeProcessIdentity").mockReturnValue({ state: "alive", identity: { platform: "darwin", startToken: "123" } });
  const send = (message: unknown, handle: unknown) => {
    const address = handle instanceof Server ? handle.address() : null;
    if (address === null || typeof address === "string" || address.port <= 0) throw new Error("Missing launcher bind");
    expect(message).toEqual({ type: "relay-build-bound", lockPort: address.port, outdir: backendBundle(root).outdir });
    queueMicrotask(() => {
      build.emit("message", { type: "relay-built", generation: "b".repeat(64) });
      build.emit("exit", 0);
    });
    return true;
  };
  Object.defineProperty(build, "send", { value: send });
  setForkResult();
  const intercepted = new Error("intercept backend spawn");
  let command = "";
  interceptSpawn((program, args) => {
    command = [program, ...(args ?? [])].join(" ");
    throw intercepted;
  });
  let backendArguments: readonly string[] | undefined;
  const code = await startRelayFromCheckout(["serve"], {
    directory: join(home, "launcher"), lockPort: 0, write: vi.fn(), writeError: vi.fn(),
    load: async () => ({
      runRelayCommand: (args, options) => {
        backendArguments = options.backendArguments;
        return runRelayCommand(args, options);
      },
    }),
  });
  return { code, command, intercepted, backendArguments };
}

function syntheticReleaseChannel(operations: string[], generation: string) {
  const status: { exitCode: number | null } = { exitCode: 0 };
  const channel = Object.assign(new EventEmitter(), {
    connected: false,
    disconnect: () => { child.disconnect(); },
    stderr: { write: vi.fn(() => true) },
    send: (message: { type: string; generation: string }, written: (error: Error | null) => void) => {
      operations.push(message.type);
      child.emit("message", message);
      written(null);
      return true;
    },
  });
  const drain = () => {
    child.exitCode = 0;
    operations.push("stop dashboard");
    return true;
  };
  const child = Object.assign(new EventEmitter(), status, {
    pid: 4321, signalCode: null, connected: false, kill: vi.fn(drain),
    unref: vi.fn(() => { operations.push("release launcher"); }),
    disconnect: () => {
      child.connected = channel.connected = false;
      channel.emit("disconnect");
      child.emit("disconnect");
    },
    send: (message: { type: string; generation: string }, written: (error: Error | null) => void) => {
      operations.push(message.type);
      channel.emit("message", message);
      written(null);
      return true;
    },
  });
  channel.on("SIGTERM", drain);
  let controller: ReturnType<typeof watchReleaseController> | undefined;
  const start = () => {
    controller?.close();
    controller = watchReleaseController(channel);
    child.connected = channel.connected = true;
    child.exitCode = null;
    const launch = controller;
    queueMicrotask(() => { void launch.publish(generation).then(launch.prepare).catch(drain); });
  };
  return { child, start };
}

export function mockProductionLaunch(checkout: string, operations: string[], { competingListener, generation, target }: {
  competingListener: boolean; generation: string; target: { commit: string; tag: string; tree: string };
}) {
  vi.spyOn(quitProcesses, "acquireProductionLauncherLock").mockImplementation(() => syntheticLauncherLock());
  vi.spyOn(quitProcesses, "captureQuitProcesses").mockReturnValue({ assertCurrent: vi.fn(), exited: () => true });
  const { spawn, spawnSync } = mockedChildProcesses(vi);
  const { child, start } = syntheticReleaseChannel(operations, generation);
  vi.mocked(acquireRuntimeLifetimeLock).mockImplementation(async () => {
    const lock = await RuntimeLifetimeLock.acquire(0);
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
    expect(signal).toBe(0);
    if (child.exitCode !== null) throw Object.assign(new Error("Exited"), { code: "ESRCH" });
    return true;
  });
  spawn.mockImplementation((program, args) => {
    expect([program, ...(args ?? [])]).toEqual([
      process.execPath, join(checkout, "scripts", "dev", "relay-start.ts"), "serve-release", target.commit, target.tag, target.tree,
    ]);
    operations.push("start dashboard");
    start();
    return child as unknown as ReturnType<typeof spawn>;
  });
  spawnSync.mockImplementation(() => {
    const competingPid = competingListener && operations.includes("stop dashboard") ? "4322" : "";
    const stdout = child.exitCode === null ? String(child.pid) : competingPid;
    return { pid: 0, output: [], signal: null, status: stdout === "" ? 1 : 0, stdout, stderr: "" };
  });
  return { child, kill };
}

export function syntheticProductionQuit(workspace: string, lostReply: boolean) {
  const { spawnSync } = mockedChildProcesses(vi);
  const installationId = "22222222-2222-4222-8222-222222222222";
  const control = join(workspace, ".tracker", "control");
  const intent = join(control, "release-quit-hold", "intent.json");
  mkdirSync(control, { recursive: true, mode: 0o700 });
  writeFileSync(join(control, "installation.json"), JSON.stringify({ schemaVersion: 1, installationId, workspace }), { mode: 0o600 });
  const listener = (running: boolean) => {
    spawnSync.mockReturnValue({
      pid: 0, output: [], signal: null, status: running ? 0 : 1, stdout: running ? "4321" : "", stderr: "",
    });
  };
  const runtimeGeneration = 4;
  let original: Buffer | undefined;
  const received = vi.fn();
  listener(true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/application-lifecycle")) return Response.json({ state: "ready", runtimeGeneration, targets: [], pause: "running", update: "idle" });
    if (!url.endsWith("/commands")) return productionFetch(url, init);
    if (init.method !== "POST" || typeof init.body !== "string") throw new Error("Expected an authenticated quit.");
    const command = ApplicationCommandRequestSchema.parse(JSON.parse(init.body));
    expect(new Headers(init.headers).get("x-relay-session")).toBe("active." + "a".repeat(64));
    original = readFileSync(intent);
    expect(JSON.parse(original.toString())).toEqual({ schemaVersion: 1, installationId, workspace,
      profileId: activeProductionWorkspace.profileId, epoch: activeProductionWorkspace.epoch, runtimeGeneration,
      commandId: command.commandId, requestedAt: command.requestedAt, prior: [] });
    received(command);
    listener(false);
    if (lostReply) throw new Error("Transport lost the applied reply.");
    return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: [{ family: "application", runtimeGeneration }] });
  }));
  return { intent, received, listener, original: () => original };
}
