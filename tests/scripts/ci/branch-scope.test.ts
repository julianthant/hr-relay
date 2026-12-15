import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scopeProblems } from "../../../scripts/ci/branch-scope.js";
import { invalidLandingHeads } from "../../support/helpers/names-check-cases.js";

const script = fileURLToPath(new URL("../../../scripts/ci/branch-scope.ts", import.meta.url));
const scope = (head: string, extra: Partial<Parameters<typeof scopeProblems>[0]> = {}) =>
  scopeProblems({ head, labels: [], changed: [], tests: [], ...extra });

describe("branch prefix scope", () => {
  it.each(invalidLandingHeads)("rejects invalid batch scope for %s", head => {
    expect(scope(head)).toEqual([expect.stringContaining(head)]);
  });

  it.each([
    { label: "a batch combining source, tests and docs from different members", head: "landing/batch-42", extra: { changed: ["src/cli.ts", "tests/cli.test.ts", "docs/README.md"] }, problem: "" },
    { label: "a ci head without the label", head: "ci/pr-prefixes", extra: {}, problem: "needs-human" },
    { label: "a labelled ci head", head: "ci/pr-prefixes", extra: { labels: ["reviewed", "needs-human"] }, problem: "" },
    { label: "a docs head with prose and images", head: "docs/reference-links", extra: { changed: ["README.md", "docs/images/run-flow.svg"] }, problem: "" },
    { label: "a docs head that touches source", head: "docs/reference-links", extra: { changed: ["README.md", "src/cli.ts"] }, problem: '"src/cli.ts"' },
    { label: "a test head with tests and scripts", head: "test/storage-fixtures", extra: { changed: ["tests/a.test.ts", "scripts/test/ci-files.ts"] }, problem: "" },
    { label: "a test head that touches source", head: "test/storage-fixtures", extra: { changed: ["tests/a.test.ts", "src/cli.ts"] }, problem: '"src/cli.ts"' },
    { label: "a chore head", head: "chore/ci-other", extra: { changed: ["src/cli.ts", ".github/workflows/pr.yml"] }, problem: "" },
    { label: "a task head", head: "task/ci/demo", extra: { changed: ["src/cli.ts"] }, problem: "" },
    { label: "a dependabot head", head: "dependabot/npm_and_yarn/tool", extra: { changed: ["package.json"] }, problem: "" },
  ])("judges $label", ({ head, extra, problem }) => {
    const problems = scope(head, extra);
    if (problem === "") expect(problems).toEqual([]);
    else expect(problems).toEqual([expect.stringContaining(problem)]);
  });

  it("lets a refactor move assertions between test files and rejects an added, removed or edited one", () => {
    const head = "refactor/storage-readers";
    const moved = [{ before: "expect(a).toBe(1);\nconst kept = 1;", after: "" }, { before: "", after: "  expect(a).toBe(1);\nconst renamed = 1;" }];
    expect(scope(head, { tests: moved })).toEqual([]);
    expect(scope(head, { tests: [{ before: "expect(a).toBe(1);", after: "expect(a).toBe(2);" }] })).toEqual([
      "A refactor/ pull request keeps every test assertion; removed: expect(a).toBe(1);",
      "A refactor/ pull request keeps every test assertion; added: expect(a).toBe(2);",
    ]);
    expect(scope(head, { tests: [{ before: "assert.ok(a);\nassert.ok(a);", after: "assert.ok(a);" }] })).toEqual([
      "A refactor/ pull request keeps every test assertion; removed: assert.ok(a);",
    ]);
    expect(scope("fix/storage-readers", { tests: [{ before: "expect(a).toBe(1);", after: "" }] })).toEqual([]);
  });

  it("reads the pull request diff from git and exits 1 with each problem", () => {
    const cwd = mkdtempSync(join(tmpdir(), "branch-scope-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const write = (path: string, text: string): void => {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    };
    const commit = (): string => {
      git("add", ".");
      git("-c", "user.name=Scope test", "-c", "user.email=scope@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
      return git("rev-parse", "HEAD");
    };
    const check = (base: string, head: string, labels: string[] = []) =>
      spawnSync(process.execPath, [script, base, head, JSON.stringify(labels)], { cwd, encoding: "utf8" });
    try {
      git("init", "-q");
      write("tests/value.test.ts", "expect(value).toBe(1);\n");
      write("src/value.ts", "export const value = 1;\n");
      const base = commit();
      write("tests/value.test.ts", "expect(value).toBe(2);\n");
      write("src/value.ts", "export const value = 2;\n");
      commit();

      const refactor = check(base, "refactor/value-shape");
      expect(refactor.status).toBe(1);
      expect(refactor.stderr).toContain("removed: expect(value).toBe(1);");
      expect(refactor.stderr).toContain("added: expect(value).toBe(2);");
      const tests = check(base, "test/value-cases");
      expect(tests.status).toBe(1);
      expect(tests.stderr).toContain('"src/value.ts"');
      expect(check(base, "fix/value-off-by-one").status).toBe(0);
      expect(check(base, "ci/value-check").status).toBe(1);
      expect(check(base, "ci/value-check", ["needs-human"]).status).toBe(0);
      expect(check("not-a-sha", "fix/value-off-by-one").status).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("runs in the PR metadata job after the workflow allowlist", () => {
    const workflow = readFileSync(new URL("../../../.github/workflows/pr.yml", import.meta.url), "utf8");
    const step = workflow.split("\n      - name: Check the branch prefix scope\n")[1]?.split("\n\n")[0] ?? "";
    expect(step).toContain("PR_HEAD_REF: ${{ github.head_ref }}");
    expect(step).toContain("PR_LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}");
    expect(step).toContain('run: node scripts/ci/branch-scope.ts "$PR_BASE_SHA" "$PR_HEAD_REF" "$PR_LABELS"');
    expect(workflow.indexOf("allowed-workflows.ts")).toBeLessThan(workflow.indexOf("branch-scope.ts"));
  });
});
