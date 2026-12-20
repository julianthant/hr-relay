import { ChildProcess, fork, spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { runRelayCommand } from "../../../../scripts/dev/relay.js";
import { backendBundle, startRelayFromCheckout } from "../../../../scripts/dev/relay-start.js";
import * as identity from "../../../../src/backend/storage/admission/process-identity.js";
import { githubRelease, remote, repository } from "../../../../scripts/release/github.js";

export function installCheckout(checkout: string, output: string, status = 0): string {
  const bin = join(checkout, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const tsx = join(bin, "tsx");
  writeFileSync(tsx, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "${join(checkout, "invocation")}"\nprintf '${output.replaceAll("\n", "\\n")}'\nexit ${String(status)}\n`);
  chmodSync(tsx, 0o755);
  return checkout;
}

const target = { tag: "v2026.11.30", commit: "a".repeat(40) };

export function releaseRepository(checkout: string, previous: boolean, operations: string[], { report, publishedTree = "1".repeat(40) }: { report: (message: string) => void; publishedTree?: string }) {
  const before = { tag: `${target.tag}.2`, commit: "b".repeat(40) };
  const attempted = { tag: `${target.tag}.10`, commit: target.commit };
  const draft = { tag: `${target.tag}.9`, commit: "c".repeat(40) };
  const later = { tag: `${target.tag}.11`, commit: "f".repeat(40) };
  const other = { tag: target.tag, commit: "d".repeat(40) };
  const commits = new Map([attempted, draft, later, ...(previous ? [other, before] : [])].map(({ tag, commit }) => [`refs/tags/${tag}`, commit]));
  const tags = [...commits].map(([ref, commit]) => `${commit}\t${ref}`).join("\n");
  const releases = [`${attempted.tag}\tfalse`, `${draft.tag}\ttrue`, `${later.tag}\tfalse`,
    ...(previous ? [`${other.tag}\tfalse`, `${before.tag}\tfalse`] : [])].join("\n");
  let head: string | undefined;
  const git = (program: string, args: readonly string[], command: string) => {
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
  };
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
  return { github, git, before, attempted, head: () => head };
}

export async function captureCheckoutLauncher(home: string, root: string) {
  vi.spyOn(identity, "observeProcessIdentity").mockReturnValue({ state: "alive", identity: { platform: "darwin", startToken: "123" } });
  const build = new ChildProcess();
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
  vi.mocked(fork).mockReturnValueOnce(Object.defineProperty(build, "send", { value: send }));
  const intercepted = new Error("intercept backend spawn");
  let command = "";
  vi.mocked(spawn).mockImplementationOnce((program, args) => {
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
