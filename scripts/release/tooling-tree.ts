import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

function runGit(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function assertGitEnvironment(): void {
  if (Object.keys(process.env).some(key => key.startsWith("GIT_"))) {
    throw new Error("Release tooling requires an unambiguous Git environment. Remove Git environment overrides first.");
  }
}

export function gitInCheckout(checkout: string, args: string[], run = runGit): string {
  assertGitEnvironment();
  return run([
    "--no-replace-objects", "--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args,
  ]);
}

export function cleanCheckoutTree(checkout: string, role: "release tooling" | "production", run = runGit): string {
  assertGitEnvironment();
  let tree: string;
  let status: string;
  let index: string;
  try {
    const root = realpathSync(checkout);
    if (role === "production" && root !== checkout) throw new Error("Wrong production root.");
    const git = (...args: string[]) => gitInCheckout(root, args, run);
    if (git("rev-parse", "--show-toplevel") !== root) throw new Error("Wrong Git root.");
    tree = git("rev-parse", "--verify", "HEAD^{tree}");
    status = git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none");
    index = git("ls-files", "-v");
  } catch {
    throw new Error(`Could not verify the ${role} Git tree.`);
  }
  if (status !== "" || index.split("\n").some(line => /^[a-zS] /u.test(line))) {
    const label = role === "production" ? "Production" : "Release tooling";
    throw new Error(`${label} checkout has local changes or hidden index entries.`);
  }
  return tree;
}

export function verifyToolingTree(expected: string, checkout = resolve(import.meta.dirname, "../.."), run = runGit): void {
  if (!/^[0-9a-f]{40}$/u.test(expected)) throw new Error("Missing or invalid approved release tree.");
  if (cleanCheckoutTree(checkout, "release tooling", run) !== expected) throw new Error("Release tooling tree differs from the approved release tree.");
}
