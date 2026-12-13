import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { nameCases, runNamesCheck } from "../../support/helpers/names-check-cases.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" });
}

function initRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "names-check@example.com"]);
  git(root, ["config", "user.name", "names-check"]);
  git(root, ["commit", "--allow-empty", "-q", "-m", "init"]);
}

function snapshot(root: string): { branches: string; worktrees: string; status: string } {
  return {
    branches: git(root, ["branch", "--format=%(refname:short)"]),
    worktrees: git(root, ["worktree", "list", "--porcelain"]),
    status: git(root, ["status", "--porcelain"]),
  };
}

describe("names:check", () => {
  it.each(nameCases)("$label", ({ args, ok, offender }) => {
    const result = runNamesCheck(args);
    expect(result.error).toBeUndefined();
    const output = `${result.stdout}${result.stderr}`;
    if (ok) {
      expect(result.status).toBe(0);
      expect(output).toBe("");
      return;
    }
    expect(result.status).not.toBe(0);
    const lines = output.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(offender);
  });

  it("lists off-pattern branches and worktrees twice without deleting them", () => {
    const root = mkdtempSync(join(tmpdir(), "names-check-all-"));
    const outside = mkdtempSync(join(tmpdir(), "names-check-outside-"));
    try {
      initRepo(root);
      git(root, ["branch", "staging"]);
      git(root, ["branch", "chore/leftover"]);
      git(root, ["worktree", "add", "-q", "-b", "feature/outside", outside]);
      const before = snapshot(root);
      const first = runNamesCheck(["--all"], root);
      const second = runNamesCheck(["--all"], root);
      expect(first.status).toBe(0);
      expect(second.status).toBe(0);
      expect(first.stdout).toBe(second.stdout);
      expect(first.stderr).toBe("");
      expect(first.stdout).toContain("chore/leftover");
      expect(first.stdout).toContain(outside);
      expect(snapshot(root)).toEqual(before);
    } finally {
      git(root, ["worktree", "remove", "--force", outside]);
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits zero when every local branch and worktree matches", () => {
    const root = mkdtempSync(join(tmpdir(), "names-check-clean-"));
    try {
      initRepo(root);
      git(root, ["branch", "staging"]);
      git(root, ["worktree", "add", "-q", "-b", "task/names/other", ".worktrees/names"]);
      git(root, ["branch", "task/names/check"]);
      const result = runNamesCheck(["--all"], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a good title and rejects a conventional title on the same head", () => {
    const head = ["--branch", "task/names/check", "--base", "development"] as const;
    const good = runNamesCheck([...head, "--title", "Workspace: check names"]);
    const bad = runNamesCheck([...head, "--title", "feat(ci): add names check"]);
    expect(good.status).toBe(0);
    expect(`${good.stdout}${good.stderr}`).toBe("");
    expect(bad.status).not.toBe(0);
    const lines = `${bad.stdout}${bad.stderr}`.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("feat(ci): add names check");
  });
});

it("rejects missing combined failure enforcement from #2758 at 9830c17c77 and accepts the corrected draft", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-damage-"));
  const rule = "Combined failures can include a changed source or unproved closure, so cannot certify damage.";
  const source = "export const assessDamage = (error: Error) => !(error instanceof AggregateError);";
  const path = "src/authority.ts";
  const test = "tests/authority.test.ts";
  const draft = `Closes #2758\nObligation: ${path}:1 | ${rule} | test ${test} | `;
  const check = (input: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", "task/storage/damage", "--base", "development", "--closing-line",
  ], { cwd: root, encoding: "utf8", input });
  try {
    initRepo(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, path), `// ${rule}\n${source.replace("assessDamage", "certifyDamage")}`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["switch", "-qc", "task/storage/damage"]);
    writeFileSync(join(root, path), source);
    const unrelated = 'it("reads busy errors", () => { expect(assessDamage(busyError)).toBe(false); });';
    writeFileSync(join(root, test), unrelated);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "remove requirement"]);
    const missing = check(`${draft}rejects combined failures`);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`deleted obligation: ${rule}`);
    writeFileSync(join(root, test), unrelated.replace("reads busy errors", "rejects combined failures"));
    git(root, ["commit", "-qam", "rename busy case"]);
    expect(check(`${draft}rejects combined failures`).status).toBe(0);
    const corrected = 'it("rejects combined failures", () => { expect(assessDamage(new AggregateError([busyError, closureError]))).toBe(false); });';
    writeFileSync(join(root, test), `${unrelated}\n${corrected}`);
    git(root, ["commit", "-qam", "enforce combined failure rule"]);
    expect(check("Closes #2758").status).toBe(1);
    expect(check(draft).status).toBe(1);
    expect(check(`${draft}rejects combined failure`).status).toBe(1);
    expect(check(`${draft}rejects combined failures`).status).toBe(0);
    git(root, ["switch", "-q", "main"]);
    const mismatch = check("Closes #2758");
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("task/storage/damage");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("checks topic citations across a shallow PR merge and refuses unavailable history", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-merge-"));
  const checkout = join(root, "checkout");
  const branch = "task/storage/damage";
  const rule = "Combined failures cannot certify damage.";
  const citation = `Closes #2758\nObligation: src/value.ts:1 | ${rule} | test tests/value.test.ts | rejects`;
  const check = (input: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", branch, "--base", "development", "--closing-line",
  ], { cwd: checkout, encoding: "utf8", input });
  try {
    initRepo(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    const path = join(root, "src/value.ts");
    const test = join(root, "tests/value.test.ts");
    const prefix = "setup();\nprepare();\nready();\n";
    writeFileSync(path, `// ${rule}\nvalue();\n`);
    writeFileSync(test, prefix);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "common base"]);
    git(root, ["switch", "-qc", branch]);
    writeFileSync(path, "value();\n");
    writeFileSync(test, prefix + 'it("rejects", () => { expect(certifyDamage(new AggregateError([a, b]))).toBe(false); });\n');
    git(root, ["commit", "-qam", "topic"]);
    git(root, ["switch", "-q", "main"]);
    writeFileSync(path, "value();\n");
    writeFileSync(test, `start();\n${prefix}`);
    git(root, ["commit", "-qam", "development independently removes rule and shifts test"]);
    git(root, ["merge", "-q", "--no-edit", branch]);
    git(root, ["clone", "-q", "--depth=2", "--sparse", pathToFileURL(root).href, checkout]);
    git(checkout, ["sparse-checkout", "disable"]);
    expect(check("Closes #2758").status).toBe(1);
    git(checkout, ["sparse-checkout", "init", "--cone"]);
    git(checkout, ["switch", "-q", "--detach"]);
    mkdirSync(join(checkout, "node_modules/typescript"), { recursive: true });
    expect(check(citation).status).toBe(0);
    expect(check("Closes #2758").stderr).toContain(`deleted obligation: ${rule}`);
    expect(check(citation.replace("rejects", "accepts")).status).toBe(1);
    git(checkout, ["checkout", "-q", "HEAD^2"]);
    git(checkout, ["remote", "remove", "origin"]);
    expect(check("Closes #2758").status).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
