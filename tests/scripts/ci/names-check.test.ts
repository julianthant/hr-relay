import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compose, corrected, dashboardMap, diagnosticsMap, discovery, discoveryMap, discoveryText,
  explanation, git, initRepo, invalidDrafts, linked, linkedText, MAP_PAGE, planSections, rolloutSections, stale, upgrade,
} from "../../support/fixtures/docs-existence.js";
import { nameCases, runNamesCheck } from "../../support/helpers/names-check-cases.js";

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

describe("names:check draft documentation impact", () => {
  function prepare(root: string, page: string, extraPage = "", source = upgrade): void {
    initRepo(root);
    mkdirSync(join(root, dirname(source)), { recursive: true });
    mkdirSync(join(root, "docs/reference"), { recursive: true });
    writeFileSync(join(root, source), "store(59)\n");
    writeFileSync(join(root, MAP_PAGE), page);
    if (extraPage) writeFileSync(join(root, linked), extraPage);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["branch", "origin/development"]);
    git(root, ["switch", "-qc", "task/docs/check"]);
  }

  function checkDraft(root: string, body: string) {
    writeFileSync(join(root, "pr-body.md"), body);
    return runNamesCheck(["--base", "development", "--draft", "pr-body.md"], root);
  }

  it.each(["edit", "rename", "delete"])("resolves a dashboard row member on %s", (change) => {
    const root = mkdtempSync(join(tmpdir(), "docs-row-"));
    try {
      prepare(root, dashboardMap, "", compose);
      if (change === "edit") writeFileSync(join(root, compose), "export {};");
      else git(root, change === "rename" ? ["mv", compose, "src/new.ts"] : ["rm", compose]);
      git(root, ["commit", "-qam", change]);
      const result = checkDraft(root, "");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${MAP_PAGE}:7: ${compose} changed`);
      expect(checkDraft(root, explanation).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["edit", "delete", "add"])("checks every shortened discovery passage on %s", (change) => {
    const root = mkdtempSync(join(tmpdir(), "docs-short-"));
    try {
      prepare(root, discoveryMap, discoveryText, change === "add" ? upgrade : discovery);
      if (change === "delete") git(root, ["rm", discovery]);
      else {
        mkdirSync(join(root, dirname(discovery)), { recursive: true });
        writeFileSync(join(root, discovery), "export {};");
        git(root, ["add", discovery]);
      }
      git(root, ["commit", "-qm", change]);
      const result = checkDraft(root, "");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${MAP_PAGE}:1: ${discovery} changed`);
      expect(result.stderr).toContain(`${MAP_PAGE}:3: ${discovery} changed`);
      expect(result.stderr).toContain(`${linked}:1: ${discovery} changed`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not guess which file an ambiguous bare name describes", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-ambiguous-"));
    try {
      prepare(root, discoveryText, "", discovery);
      mkdirSync(join(root, "other"));
      writeFileSync(join(root, "other/runner-source-discovery.ts"), "export {};");
      git(root, ["add", "other"]);
      git(root, ["commit", "-qm", "second discovery file"]);
      git(root, ["branch", "-f", "origin/development"]);
      writeFileSync(join(root, discovery), "export const value = 1;");
      git(root, ["commit", "-qam", "edit one file"]);
      expect(checkDraft(root, "").status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["move", "delete"])("checks a directory on %s but ignores child edits", (change) => {
    const root = mkdtempSync(join(tmpdir(), "docs-dir-"));
    const folder = "src/backend/logs/diagnostics";
    try {
      prepare(root, diagnosticsMap, `[Storage source](../../${folder})`, `${folder}/capture.ts`);
      writeFileSync(join(root, folder, "capture.ts"), "export {};");
      git(root, ["commit", "-qam", "edit capture"]);
      expect(checkDraft(root, "").status).toBe(0);
      git(root, change === "move" ? ["mv", folder, "src/moved"] : ["rm", "-r", folder]);
      git(root, ["commit", "-qm", change]);
      const result = checkDraft(root, "");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${MAP_PAGE}:7: ${folder}/ changed`);
      expect(result.stderr).toContain(`${linked}:1: ${folder}/ changed`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(rolloutSections)("reports a retained rollout line across heading edits %#", ({ base, decorated, renamed, shifted, inserted, unchanged, corrected }) => {
    const root = mkdtempSync(join(tmpdir(), "docs-rollout-"));
    try {
      prepare(root, base, "", "src/plan.ts");
      writeFileSync(join(root, "src/plan.ts"), "export {};");
      for (const page of [decorated, renamed, shifted, inserted]) {
        writeFileSync(join(root, MAP_PAGE), page);
        git(root, ["commit", "-qam", "edit only the rollout heading in the map"]);
        const stalePlan = checkDraft(root, "");
        expect(stalePlan.status).toBe(1);
        expect(stalePlan.stderr).toContain("src/plan.ts changed");
      }
      writeFileSync(join(root, MAP_PAGE), unchanged);
      git(root, ["commit", "-qam", "add historical rollout"]);
      const result = checkDraft(root, "");
      expect(result.status).toBe(1);
      expect(result.stderr.match(/src\/plan\.ts changed/gu)).toHaveLength(1);
      writeFileSync(join(root, MAP_PAGE), corrected);
      git(root, ["commit", "-qam", "correct current rollout"]);
      expect(checkDraft(root, "").status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { owner: "section", page: "## A\nPaths relative to `src/a/`.\nRun `plan.ts`.\n", line: 3 },
    { owner: "row", page: "| `src/a/` | Run `plan.ts`. |\n", line: 1 },
    { owner: "row with plain text", page: "| `src/a/` | Run plan.ts. |\n", line: 1 },
  ])("prefers the $owner owner over a repository-root namesake", ({ page, line }) => {
    const root = mkdtempSync(join(tmpdir(), "docs-owner-"));
    const owned = "src/a/plan.ts";
    try {
      prepare(root, page, "", owned);
      writeFileSync(join(root, "plan.ts"), "export {};\n");
      git(root, ["add", "plan.ts"]);
      git(root, ["commit", "-qm", "add root namesake"]);
      git(root, ["branch", "-f", "origin/development"]);
      writeFileSync(join(root, "plan.ts"), "export const value = 1;\n");
      git(root, ["commit", "-qam", "edit the root file"]);
      expect(checkDraft(root, "").status).toBe(0);
      writeFileSync(join(root, owned), "export {};\n");
      git(root, ["commit", "-qam", "edit the owned file"]);
      expect(checkDraft(root, "").stderr).toContain(`${MAP_PAGE}:${line}: ${owned} changed`);
      git(root, ["rm", owned]);
      git(root, ["commit", "-qm", "remove the owned file"]);
      const result = checkDraft(root, "");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${MAP_PAGE}:${line}: ${owned} changed`);
      expect(result.stderr).not.toContain(`${MAP_PAGE}:${line}: plan.ts changed`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports identical plan text only under the owner that lost its file", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-section-"));
    try {
      prepare(root, planSections, "", "src/a/plan.ts");
      mkdirSync(join(root, "src/b"));
      writeFileSync(join(root, "src/b/plan.ts"), "export {};");
      writeFileSync(join(root, "src/a/keep.ts"), "export {};");
      git(root, ["add", "src"]);
      git(root, ["commit", "-qm", "both owners"]);
      git(root, ["branch", "-f", "origin/development"]);
      git(root, ["rm", "src/a/plan.ts"]);
      git(root, ["commit", "-qm", "remove first plan"]);
      const result = checkDraft(root, "");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${MAP_PAGE}:3: src/a/plan.ts changed`);
      expect(result.stderr).not.toContain(`${MAP_PAGE}:6:`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(invalidDrafts)("does not exempt a page with $label", ({ body }) => {
    const root = mkdtempSync(join(tmpdir(), "docs-reason-"));
    try {
      prepare(root, stale);
      git(root, ["rm", upgrade]);
      git(root, ["commit", "-qm", "remove upgrade"]);
      const result = checkDraft(root, body);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(MAP_PAGE);
      const line = body.split("\n").findLastIndex((text) => text.includes("Docs unaffected"));
      expect(result.stderr).toContain(`Invalid Docs unaffected declaration on line ${line + 1}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects #2593 at 49b967df2d until the workbook migration passage changes", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-impact-"));
    try {
      prepare(root, `${stale}\nOther files are unchanged.\n`);
      writeFileSync(join(root, upgrade), "capture(59)\nstore(61)\n");
      writeFileSync(join(root, MAP_PAGE), `${stale}\nOther files moved.\n`);
      git(root, ["commit", "-qam", "move storage to migration 61"]);
      const rejected = checkDraft(root, "Title: Storage: carry versions");
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain(`${MAP_PAGE}:1`);
      expect(rejected.stderr).toContain(upgrade);
      expect(rejected.stderr).toContain("migration 59");
      writeFileSync(join(root, MAP_PAGE), `${corrected}\nOther files moved.\n`);
      git(root, ["commit", "-qam", "correct the map"]);
      expect(checkDraft(root, "").status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks the task merge against its first parent with only PR metadata arguments", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-merge-"));
    try {
      prepare(root, stale);
      writeFileSync(join(root, upgrade), "store(61)\n");
      git(root, ["commit", "-qam", "change migration"]);
      git(root, ["switch", "-q", "main"]);
      git(root, ["merge", "--no-ff", "-qm", "proposed merge", "task/docs/check"]);
      git(root, ["branch", "-d", "origin/development"]);
      const result = spawnSync(process.execPath, [
        join(process.cwd(), "scripts/ci/names-check.ts"), "--branch", "task/docs/check",
        "--base", "development", "--closing-line",
      ], { cwd: root, input: "Closes #2972", encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${MAP_PAGE}:1: ${upgrade} changed`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["rename", "delete"])("checks both pages for a %s against the common ancestor", (change) => {
    const root = mkdtempSync(join(tmpdir(), "docs-links-"));
    try {
      prepare(root, stale, linkedText);
      git(root, ["switch", "-q", "main"]);
      git(root, ["rm", upgrade]);
      git(root, ["commit", "-qm", "remove on development too"]);
      git(root, ["branch", "-f", "origin/development"]);
      git(root, ["switch", "-q", "task/docs/check"]);
      git(root, change === "rename" ? ["mv", upgrade, "src/new.ts"] : ["rm", upgrade]);
      git(root, ["commit", "-qm", change]);
      const reason = "The documented migration order stays the same.";
      const first = `Docs unaffected: ${MAP_PAGE} — ${reason}`;
      const second = `Docs unaffected: ${linked} — `;
      expect(checkDraft(root, first).stderr).toContain(linked);
      const rejected = checkDraft(root, `${first}\n${second}   `);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain(linked);
      expect(checkDraft(root, `${first}\n${second}${reason}`).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
