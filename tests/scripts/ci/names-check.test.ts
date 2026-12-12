import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const ceilings = "tests/architecture/tooling/helpers/source-size-ceilings.json";
const explorer = "src/backend/runs/queries/explorer.ts";
const draftArgs = ["--issue", "2706", "--draft", "pr-body.md", "--owned", "src/owned.ts"];

function commitFiles(root: string, files: Record<string, unknown>): void {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof data === "string" ? data : JSON.stringify(data));
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "fixture"]);
}

function withTask(check: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "names-check-draft-"));
  try {
    initRepo(root);
    commitFiles(root, { [ceilings]: { files: { [explorer]: 735, "src/other.ts": 410 } } });
    git(root, ["branch", "task/dashboard-speed/list-page-cost"]);
    commitFiles(root, { "base-only.ts": "export {};" });
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["checkout", "-q", "task/dashboard-speed/list-page-cost"]);
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function draftResult(root: string, body: string, owned: string[] = []) {
  writeFileSync(join(root, "pr-body.md"), body);
  return runNamesCheck([...draftArgs, ...owned.flatMap(path => ["--owned", path])], root);
}

describe("task PR declarations", () => {
  it("rejects the missing Explorer reduction from #2706 b17018f518 and accepts its correction", () => {
    withTask(root => {
      commitFiles(root, { [ceilings]: { files: { [explorer]: 731 } }, "src/owned.ts": "export {};" });
      const draft = `Title: Explorer: shorten turns\nCloses #2706\n${ceilings} files src/other.ts 410 -> removed\n`;
      const missing = `${ceilings} files ${explorer} 735 -> 731`;
      const rejected = draftResult(root, draft);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr.trim()).toBe(`PR_BODY: missing ${missing}`);
      expect(draftResult(root, draft + missing.replace("731", "732")).status).toBe(1);
      expect(draftResult(root, draft + missing).status).toBe(0);
    });
  });

  it("requires a draft and the task's own closing line", () => {
    withTask(root => {
      expect(runNamesCheck(["--issue", "2706"], root).stderr).toContain("--draft");
      expect(runNamesCheck(draftArgs, root).stderr).toContain("pr-body.md");
      expect(draftResult(root, "Closes #2661").stderr).toContain("Closes #2706");
      expect(draftResult(root, "Closes #2706\nCloses #2661").status).toBe(1);
      expect(draftResult(root, "Closes #2706\r\n").status).toBe(0);
    });
  });

  it("distinguishes rules for the same source and both sides of an implied move", () => {
    withTask(root => {
      const shape = "tests/architecture/tooling/helpers/shape-baseline.json";
      const scan = "tests/architecture/logs/helpers/redaction-surface-audit/surface-module-inventory.ts";
      commitFiles(root, {
        [shape]: { complexity: { [explorer]: 2 }, depth: { [explorer]: 1 } },
        [scan]: 'const SURFACE_MODULE_DISPOSITIONS = [{ module: "src/a.ts", state: "audited" }];',
        "src/old.ts": "export {};",
      });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      git(root, ["mv", "src/old.ts", "src/new.ts"]);
      commitFiles(root, {
        [shape]: { complexity: { [explorer]: 1 } },
        [scan]: 'const SURFACE_MODULE_DISPOSITIONS = [{ module: "src/a.ts", state: "no-surface" }];',
      });
      const body = `Closes #2706\n- ${shape} complexity ${explorer} 2 -> 1`;
      const missing = [`${shape} depth ${explorer} 1 -> removed`, `${scan} changed SURFACE_MODULE_DISPOSITIONS src/a.ts`, "src/old.ts", "src/new.ts"];
      const result = draftResult(root, body);
      expect(result.status).toBe(1);
      for (const line of missing) expect(result.stderr).toContain(`missing ${line}\n`);
      expect(draftResult(root, [body, ...missing.slice(0, 2), "src/old.ts", "Move the old module.", "src/new.ts", "Keep its callers working."].join("\n")).status).toBe(0);
    });
  });

  it("reports each changed registration, kept comment and implied path together", () => {
    withTask(root => {
      const kept = "tests/architecture/tooling/helpers/kept-comments.json";
      const inventory = "docs/guard-inventory.json";
      const scan = "tests/architecture/workflow-kit/task-contract-sealing.test.ts";
      commitFiles(root, {
        [kept]: [{ path: "src/vendor.ts", text: "// Vendor limit" }],
        [inventory]: { guards: [{ name: "first" }, { name: "second" }] },
        [scan]: 'assert.deepEqual(census, ["src/a.ts", "src/b.ts"]);',
        "src/importer.ts": "export {};",
      });
      const draft = `Closes #2706\n${kept}\n${inventory}\n${scan}\nsrc/importer.tsx`;
      const result = draftResult(root, draft);
      expect(result.status).toBe(1);
      const declarations = [
        `${kept} added src/vendor.ts // Vendor limit`,
        `${inventory} added first`, `${inventory} added second`,
        `${scan} added census src/a.ts`, `${scan} added census src/b.ts`, "src/importer.ts",
      ];
      for (const declaration of declarations) expect(result.stderr).toContain(`missing ${declaration}\n`);
      expect(draftResult(root, [draft, ...declarations, "Update the moved import."].join("\n")).status).toBe(0);
    });
  });
});

describe("pre-review draft boundaries", () => {
  it("distinguishes scan roots, scanned modules and dispositions while ignoring planted violations", () => {
    withTask(root => {
      const inventory = "tests/architecture/logs/helpers/redaction-surface-audit/surface-module-inventory.ts";
      const fixture = "tests/architecture/tooling/dashboard-presentation-inventory.test.ts";
      const service = "src/backend/assistant/service.ts";
      const disposition = `const SURFACE_MODULE_DISPOSITIONS = Object.freeze(schema.parse([{ module: "${service}", state: "audited" }]));`;
      commitFiles(root, {
        [inventory]: `const SURFACE_MODULE_ROOTS = Object.freeze(["src/models/dashboard"]);
          const EXTRA_SURFACE_MODULES = Object.freeze(["${service}"]);
          ${disposition}`,
        [fixture]: 'const additions = ["src/dashboard/old-probe.tsx"];',
      });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, {
        [inventory]: `const SURFACE_MODULE_ROOTS = Object.freeze(["src/models"]);
          const EXTRA_SURFACE_MODULES = Object.freeze([]);
          ${disposition}`,
        [fixture]: 'const additions = ["src/dashboard/new-probe.tsx"];',
      });
      const expected = [
        `${inventory} removed SURFACE_MODULE_ROOTS src/models/dashboard`,
        `${inventory} added SURFACE_MODULE_ROOTS src/models`,
        `${inventory} removed EXTRA_SURFACE_MODULES ${service}`,
      ];
      const result = draftResult(root, "Closes #2706", [inventory, fixture]);
      expect(result.status).toBe(1);
      for (const line of expected) expect(result.stderr).toContain(`missing ${line}\n`);
      expect(draftResult(root, ["Closes #2706", ...expected].join("\n"), [inventory, fixture]).status).toBe(0);
    });
  });

  it("distinguishes flat and grouped origins by surface and path and tracks leaf tuples", () => {
    withTask(root => {
      const audit = "tests/architecture/logs/helpers/redaction-surface-audit";
      const flat = `${audit}/assistant-surfaces.ts`;
      const grouped = `${audit}/run-detail-surfaces.ts`;
      const catalogs = (origin: string) => ({
        [flat]: `const ASSISTANT_INLINE_LEAF_ORIGINS = [["label", "${origin}"]];
          export const ASSISTANT_PART_LEAF_ORIGINS = [["label", "${origin}"]];
          export const assistantCatalog = { surfaces: [], origins: [
            { surface: "wire/assistant-history", path: "chats[].title", origin: "${origin}" },
            { surface: "request/assistant-history", path: "chats[].title", origin: "${origin}" }
          ] };`,
        [grouped]: `export const runDetailCatalog = { surfaces: {}, origins: { decisionsAndAnswers: [
          { surface: "wire/run-detail", path: "decision.label", origin: "${origin}" }
        ] } };`,
      });
      commitFiles(root, catalogs("operator-authored"));
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, catalogs("external-text"));
      const expected = [
        `${flat} changed ASSISTANT_INLINE_LEAF_ORIGINS label`,
        `${flat} changed ASSISTANT_PART_LEAF_ORIGINS label`,
        `${flat} changed origins wire/assistant-history chats[].title`,
        `${flat} changed origins request/assistant-history chats[].title`,
        `${grouped} changed origins.decisionsAndAnswers wire/run-detail decision.label`,
      ];
      const result = draftResult(root, `Closes #2706\n${grouped}`, [flat]);
      expect(result.status).toBe(1);
      for (const line of expected) expect(result.stderr).toContain(`missing ${line}\n`);
      expect(draftResult(root, ["Closes #2706", ...expected].join("\n"), [flat, grouped]).status).toBe(0);
    });
  });

  it("requires visible reasoning immediately after an implied path and ignores an indented opener", () => {
    withTask(root => {
      commitFiles(root, { "src/implied.ts": "export {};" });
      const bare = "Closes #2706\nsrc/implied.ts";
      expect(draftResult(root, bare).stderr).toContain("reason for src/implied.ts");
      expect(draftResult(root, `${bare}\n<!-- Update the import. -->`).status).toBe(1);
      expect(draftResult(root, `    ~~~\n${bare}\nUpdate the moved import.`).status).toBe(0);
    });
  });

  it("uses Git directory claims without including adjacent paths", () => {
    withTask(root => {
      commitFiles(root, { "scripts/ci/sub/check.ts": "export {};", "scripts/ci-extra/task.ts": "export {};" });
      const result = draftResult(root, "Closes #2706", ["scripts/ci/"]);
      expect(result.stderr.trim()).toBe("PR_BODY: missing scripts/ci-extra/task.ts");
      expect(draftResult(root, "Closes #2706\nscripts/ci-extra/task.ts\nUpdate the moved import.", ["scripts/ci/"]).status).toBe(0);
    });
  });

  it.each([
    ["backticks", "````md", "````"],
    ["tildes", "  ~~~", "  ~~~~"],
    ["indented false closer", "```md\n    ```", "```"],
    ["HTML comments", "<!--", "-->"],
  ])("ignores declarations inside %s and accepts visible lines", (_, start, end) => {
    withTask(root => {
      commitFiles(root, { "src/implied.ts": "export {};" });
      const visible = "Closes #2706\nsrc/implied.ts\nUpdate the moved import.";
      const hidden = [start, visible, end].join("\n");
      const result = draftResult(root, hidden);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("expected only Closes #2706");
      expect(result.stderr).toContain("missing src/implied.ts");
      expect(draftResult(root, `${hidden}\n${visible}`).status).toBe(0);
    });
  });
});
