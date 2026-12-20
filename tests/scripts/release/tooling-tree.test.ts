import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRelease } from "../../../scripts/release/release.js";
import { verifyToolingTree } from "../../../scripts/release/tooling-tree.js";

const checkout = realpathSync(resolve(import.meta.dirname, "../../.."));
const tree = "a".repeat(40);

beforeEach(() => {
  for (const key of Object.keys(process.env).filter(key => key.startsWith("GIT_"))) vi.stubEnv(key, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

function proof(status = "", headTree = tree, index = "H tracked.ts") {
  return vi.fn((args: string[]) => {
    expect(args.slice(0, 8)).toEqual([
      "--no-replace-objects", "--no-optional-locks", "-C", checkout,
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
    ]);
    const command = args.slice(8).join(" ");
    if (command === "rev-parse --show-toplevel") return checkout;
    if (command === "rev-parse --verify HEAD^{tree}") return headTree;
    if (command === "status --porcelain=v1 --untracked-files=all --ignore-submodules=none") return status;
    if (command === "ls-files -v") return index;
    throw new Error("Unexpected Git command.");
  });
}

describe("release tooling tree", () => {
  it("accepts the approved clean tree without requiring the same commit", () => {
    const run = proof();
    expect(() => verifyToolingTree(tree, checkout, run)).not.toThrow();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("pins every Git proof command to the canonical tooling checkout", () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-tooling-tree-"));
    try {
      const alias = join(directory, "tooling");
      symlinkSync(checkout, alias, "dir");
      const run = proof();
      expect(() => verifyToolingTree(tree, alias, run)).not.toThrow();
      expect(run).toHaveBeenCalledTimes(4);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects proof from a different Git root before inspecting its tree", () => {
    const run = vi.fn(() => resolve(checkout, ".."));
    expect(() => verifyToolingTree(tree, checkout, run)).toThrow(/^Could not verify the release tooling Git tree\.$/u);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([" M tracked.ts", "M  tracked.ts", "?? untracked.ts"])("rejects local changes %s", status => {
    expect(() => verifyToolingTree(tree, checkout, proof(status))).toThrow("local changes");
  });

  it.each(["S tracked.ts", "h tracked.ts"])("rejects hidden index entries %s", index => {
    expect(() => verifyToolingTree(tree, checkout, proof("", tree, index))).toThrow("hidden index entries");
  });

  it("rejects a different or missing tooling tree", () => {
    expect(() => verifyToolingTree(tree, checkout, proof("", "b".repeat(40)))).toThrow("differs");
    expect(() => verifyToolingTree(tree, checkout, proof("", ""))).toThrow("differs");
    expect(() => verifyToolingTree("", checkout, proof())).toThrow("Missing or invalid");
  });

  it("rejects Git routing ambiguity without exposing its value", () => {
    vi.stubEnv("GIT_DIR", "private-value");
    const run = proof();
    expect(() => verifyToolingTree(tree, checkout, run)).toThrow(
      /^Release tooling requires an unambiguous Git environment\. Remove Git environment overrides first\.$/u,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("fails closed with a safe report when Git proof cannot be read", () => {
    const run = vi.fn(() => { throw new Error("private-value"); });
    expect(() => verifyToolingTree(tree, checkout, run)).toThrow(/^Could not verify the release tooling Git tree\.$/u);
  });

  it("fails closed before running Git when the tooling checkout is inaccessible", () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-tooling-tree-"));
    try {
      const run = proof();
      expect(() => verifyToolingTree(tree, join(directory, "missing"), run)).toThrow(/^Could not verify the release tooling Git tree\.$/u);
      expect(run).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it("blocks every release mutation when initial tooling proof fails", async () => {
  const operations = {
    printPlan: vi.fn(), verifyPromotion: () => verifyToolingTree(tree, checkout, proof("?? untracked.ts")),
    stopIdleDashboard: vi.fn(), publish: vi.fn(), syncStaging: vi.fn(), deployAndRestartDashboard: vi.fn(),
  };
  await expect(runRelease(false, operations)).rejects.toThrow("local changes");
  expect(operations.stopIdleDashboard).not.toHaveBeenCalled();
  expect(operations.publish).not.toHaveBeenCalled();
  expect(operations.syncStaging).not.toHaveBeenCalled();
  expect(operations.deployAndRestartDashboard).not.toHaveBeenCalled();
});

it.each([
  ["a different tree", () => verifyToolingTree(tree, checkout, proof("", "b".repeat(40))), "differs"],
  ["hidden index entries", () => verifyToolingTree(tree, checkout, proof("", tree, "S tracked.ts")), "hidden index entries"],
  ["an unreadable Git proof", () => verifyToolingTree(tree, checkout, vi.fn(() => { throw new Error("private-value"); })), "Could not verify"],
] as const)("blocks every release mutation when initial tooling proof finds %s", async (_case, verifyPromotion, failure) => {
  const operations = {
    printPlan: vi.fn(), verifyPromotion,
    stopIdleDashboard: vi.fn(), publish: vi.fn(), syncStaging: vi.fn(), deployAndRestartDashboard: vi.fn(),
  };
  await expect(runRelease(false, operations)).rejects.toThrow(failure);
  expect(operations.stopIdleDashboard).not.toHaveBeenCalled();
  expect(operations.publish).not.toHaveBeenCalled();
  expect(operations.syncStaging).not.toHaveBeenCalled();
  expect(operations.deployAndRestartDashboard).not.toHaveBeenCalled();
});
