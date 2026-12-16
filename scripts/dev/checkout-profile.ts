import { execFileSync } from "node:child_process";
import { findBranch, type BranchLaunch } from "../../src/backend/app/config/branch-registry.js";
import { branchProfilesRoot, currentApplicationDataHostFacts } from "../../src/backend/app/config/launch-workspace.js";
import { BRANCH_BINDING_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";

export const BRANCH_READING_LAUNCHER = "scripts/dev/checkout-profile.ts";
const CHECKOUT_BRANCH_KEY = "relay.profileBranch";
const CREATE_PROFILE = "Create the profile with npm run profile -- staging or npm run profile -- development.";

type CheckoutGit = (args: readonly string[]) => string;

class CheckoutBranchUnrecordedError extends Error {
  constructor(checkout: string) {
    super(`Checkout ${checkout} is detached and has no recorded branch. ${CREATE_PROFILE}`);
    this.name = "CheckoutBranchUnrecordedError";
  }
}

class CheckoutBranchMismatchError extends Error {
  constructor(checkout: string, branch: string) {
    super(`Recorded branch ${branch} does not contain HEAD in checkout ${checkout}. ${CREATE_PROFILE}`);
    this.name = "CheckoutBranchMismatchError";
  }
}

class CheckoutProfileMissingError extends Error {
  constructor(checkout: string, branch: string) {
    super(`Branch ${branch} in checkout ${checkout} has no profile. Run npm run profile -- ${branch}. ${CREATE_PROFILE}`);
    this.name = "CheckoutProfileMissingError";
  }
}

function checkoutGit(checkout: string): CheckoutGit {
  return args => execFileSync("git", ["-C", checkout, ...args], {
    encoding: "utf8", env: workerBootstrapEnvironment(), stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function readOptional(git: CheckoutGit, args: readonly string[]): string | undefined {
  try { return git(args); }
  catch (error) {
    if (error instanceof Error && "status" in error && error.status === 1) return undefined;
    throw error;
  }
}

function recordedBranch(git: CheckoutGit): string | undefined {
  if (readOptional(git, ["config", "--local", "--bool", "--get", "extensions.worktreeConfig"]) !== "true") return undefined;
  return readOptional(git, ["config", "--worktree", "--get", CHECKOUT_BRANCH_KEY]) || undefined;
}

function branchContainsHead(git: CheckoutGit, branch: string): boolean {
  const ref = [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`].find(candidate =>
    readOptional(git, ["show-ref", "--verify", "--quiet", "--", candidate]) !== undefined);
  return ref !== undefined && readOptional(git, ["merge-base", "--is-ancestor", "HEAD", ref]) !== undefined;
}

function detachedBranch(checkout: string, git: CheckoutGit): string {
  const branch = recordedBranch(git);
  if (branch === undefined) throw new CheckoutBranchUnrecordedError(checkout);
  if (!branchContainsHead(git, branch)) throw new CheckoutBranchMismatchError(checkout, branch);
  return branch;
}

export interface CheckoutProfile {
  readonly profile: "staging" | "development";
  readonly branch?: BranchLaunch;
}

export function branchEnvironment(branch: BranchLaunch | undefined) {
  if (branch === undefined) return { [BRANCH_BINDING_ENV]: undefined };
  const { id, binding } = branch;
  return { [RUNTIME_PROFILE_ENV]: `branch:${binding.branch}`, [BRANCH_BINDING_ENV]: JSON.stringify({ id, binding }) };
}

export function checkoutBranch(checkout: string): string {
  const git = checkoutGit(checkout);
  return git(["branch", "--show-current"]) || detachedBranch(checkout, git);
}

export function resolveCheckoutProfile(checkout: string, named?: CheckoutProfile["profile"]): CheckoutProfile {
  const git = checkoutGit(checkout);
  const current = git(["branch", "--show-current"]);
  const branch = current || detachedBranch(checkout, git);
  if (branch === "staging" || branch === "development") return { profile: branch };
  const registered = findBranch(branchProfilesRoot(currentApplicationDataHostFacts()), branch);
  if (registered !== undefined) return { profile: "development", branch: registered };
  if (current && named !== undefined) return { profile: named };
  throw new CheckoutProfileMissingError(checkout, branch);
}

export function recordCheckoutBranch(git: CheckoutGit, branch: "staging" | "development"): void {
  git(["config", "--local", "extensions.worktreeConfig", "true"]);
  git(["config", "--worktree", CHECKOUT_BRANCH_KEY, branch]);
}
