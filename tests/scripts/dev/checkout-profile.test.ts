import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { launchOptionsFromArguments } from "../../../scripts/dev/dashboard.js";
import { recordCheckoutBranch, resolveCheckoutProfile } from "../../../scripts/dev/checkout-profile.js";
import { gitInCheckout, initGitCheckout } from "../../support/helpers/checkout-git.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function checkout(branch: string): string {
  const path = initGitCheckout(branch);
  roots.push(path);
  return path;
}

function assertProfileRefusal(path: string, name: string, detail: string): void {
  assert.throws(() => launchOptionsFromArguments([], path), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, name);
    assert.ok(error.message.includes(detail));
    assert.ok(error.message.includes("npm run profile -- staging"));
    return true;
  });
}

it.each(["staging", "development"] as const)("selects %s from an attached checkout", branch => {
  expect(launchOptionsFromArguments([], checkout(branch))).toEqual({ mode: "dashboard", profile: branch });
});

it.each(["staging", "development"] as const)("selects %s from a detached checkout with a recorded branch", branch => {
  const path = checkout(branch);
  const git = (args: readonly string[]) => gitInCheckout(path, args);
  git(["update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);
  git(["checkout", "--detach"]);
  git(["branch", "-D", branch]);
  recordCheckoutBranch(git, branch);
  expect(launchOptionsFromArguments([], path)).toEqual({ mode: "dashboard", profile: branch });
});

it("refuses a detached checkout with no worktree branch even if there is a shared setting", () => {
  const path = checkout("staging");
  gitInCheckout(path, ["checkout", "--detach"]);
  gitInCheckout(path, ["config", "--local", "relay.profileBranch", "staging"]);
  assertProfileRefusal(path, "CheckoutBranchUnrecordedError", `Checkout ${path} is detached`);
});

it.each(["older head", "missing ref"])("refuses a recorded branch with %s", refState => {
  const path = checkout("staging");
  const git = (args: readonly string[]) => gitInCheckout(path, args);
  git(["checkout", "--detach"]);
  git(["commit", "--allow-empty", "-m", "move"]);
  if (refState === "missing ref") git(["branch", "-D", "staging"]);
  recordCheckoutBranch(git, "staging");
  assertProfileRefusal(path, "CheckoutBranchMismatchError", `staging does not contain HEAD in checkout ${path}`);
});

it.each(["main", "task/example/branch"])("lets a named profile select the copy on %s but not on a profile or detached checkout", branch => {
  expect(resolveCheckoutProfile(checkout(branch), "development")).toEqual({ profile: "development" });
  expect(resolveCheckoutProfile(checkout("staging"), "development")).toEqual({ profile: "staging" });
  const detached = checkout("development");
  gitInCheckout(detached, ["checkout", "--detach"]);
  expect(() => resolveCheckoutProfile(detached, "development")).toThrow(`Checkout ${detached} is detached`);
});

it.each(["main", "task/example/branch"])("refuses the copy launcher on %s", branch => {
  const path = checkout(branch);
  assertProfileRefusal(path, "CheckoutProfileMissingError", `${branch} in checkout ${path} has no profile`);
});

it.each(["staging", "development", "task/example/branch"])("seeds %s without opening a copy", branch => {
  expect(launchOptionsFromArguments(["--seeded"], checkout(branch))).toEqual({
    branch, scenario: "everyday", profile: branch === "staging" ? "staging" : "development",
  });
});

it("refuses a seeded production checkout before building", () => {
  const path = checkout("main");
  assert.throws(() => launchOptionsFromArguments(["--seeded"], path), { name: "SeededLaunchRefusedError" });
});

it.each(["staging", "development", "task/example/branch"])("starts %s as an interactive rehearsal only when asked", branch => {
  expect(launchOptionsFromArguments(["--seeded", "--interactive"], checkout(branch))).toEqual({
    branch, scenario: "everyday", profile: branch === "staging" ? "staging" : "development", interactive: true,
  });
});

it.each([
  ["production", "main", ["--seeded", "--interactive"]],
  ["an unseeded dashboard", "development", ["--interactive"]],
  ["another commit", "development", ["--seeded", "--interactive", "--ref", "HEAD"]],
  ["another scenario", "development", ["--seeded", "--interactive", "--scenario", "signed-out"]],
  ["a desktop window", "development", ["--seeded", "--interactive", "--window"]],
  ["the backend alone", "development", ["--seeded", "--interactive", "--backend-only"]],
] as const)("refuses an interactive rehearsal of %s", (_title, branch, args) => {
  const path = checkout(branch);
  assert.throws(() => launchOptionsFromArguments(args, path), { name: "SeededLaunchRefusedError" });
});
