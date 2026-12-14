import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { it } from "vitest";
import { expression, job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const { checks } = workflowSources;

it("merges the same development revision before each fast task proof", () => {
  const changes = job(checks, "changes");
  assert.ok(changes.includes("development: ${{ steps.merge.outputs.development }}"));
  const filter = changes.split("id: filter\n")[1]?.split("predicate-quantifier:")[0];
  assert.ok(filter);
  assert.ok(filter.includes("base: ${{ steps.merge.outputs.development }}"));
  assert.ok(filter.includes("ref: ${{ steps.merge.outputs.merged }}"));
  const step = changes.split("- &task-merge\n")[1]?.split("\n      - ")[0];
  assert.ok(step);
  const condition = step.match(/^ +if: (.+)$/mu)?.[1];
  assert.ok(condition);
  const push = { event_name: "push", ref_name: "task/ci/demo" };
  assert.equal(expression(condition, {}, push, "fast"), true);
  assert.equal(expression(condition, {}, { ...push, event_name: "pull_request" }, "fast"), false);
  assert.equal(expression(condition, {}, push, "release"), false);
  assert.ok(step.includes("needs.changes.outputs.development"));
  for (const name of ["lint", "static", "privacy", "red-on-base", "ubuntu", "smoke"]) {
    const body = job(checks, name);
    assert.ok(body.includes("needs: changes"), name);
    assert.match(body, /actions\/checkout@v7[\s\S]*?- \*task-merge\n +- (?:uses: actions\/setup-node|name: Select the source-size baseline)/u);
  }
});

it.each([false, true])("checks out development with the task edits or reports a conflict (conflict=%s)", conflict => {
  const script = job(checks, "changes").split("- &task-merge\n")[1]?.split("\n      - ")[0]?.split("run: |\n")[1];
  assert.ok(script);
  const cwd = mkdtempSync(join(tmpdir(), "task-merge-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const summary = join(cwd, "summary");
  try {
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    const moved = "src/dashboard/view.ts";
    writeFileSync(join(cwd, "view.ts"), "original");
    writeFileSync(join(cwd, "symbol"), "old");
    git("add", "symbol", "view.ts");
    git("commit", "-qm", "base");
    mkdirSync(join(cwd, "src/dashboard"), { recursive: true });
    git("mv", "view.ts", moved);
    writeFileSync(join(cwd, "symbol"), "renamed");
    git("commit", "-qam", "rename");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", "HEAD^");
    writeFileSync(join(cwd, "view.ts"), "edited");
    writeFileSync(join(cwd, conflict ? "symbol" : "caller"), "task");
    git("add", ".");
    git("commit", "-qm", "task");
    git("update-ref", "refs/remotes/origin/development", "HEAD");
    const result = spawnSync("bash", ["-e", "-c", script], {
      cwd, encoding: "utf8", env: { ...process.env, DEVELOPMENT: base, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: join(cwd, "output") },
    });
    assert.equal(result.status, conflict ? 1 : 0, result.stdout + result.stderr);
    assert.ok(readFileSync(summary, "utf8").includes(base));
    if (conflict) assert.match(result.stdout, /::error::.*merge development/iu);
    else {
      const output = readFileSync(join(cwd, "output"), "utf8");
      const development = output.match(/^development=([a-f0-9]{40})$/mu)?.[1];
      const merged = output.match(/^merged=([a-f0-9]{40})$/mu)?.[1];
      assert.ok(development && merged);
      assert.equal(development, base);
      assert.equal(merged, git("rev-parse", "HEAD"));
      assert.equal(git("show", `${merged}:${moved}`), "edited");
      assert.deepEqual(git("diff", "--name-only", development, merged).split("\n"), ["caller", moved]);
      const smoke = job(checks, "changes").match(/^ {12}smoke:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
      assert.ok(smoke);
      const patterns = [...smoke.matchAll(/- '([^']+)'/gu)].map(match => match[1]);
      const matches = (path: string) => patterns.every(pattern => pattern.startsWith("!")
        ? !matchesGlob(path, pattern.slice(1)) : matchesGlob(path, pattern));
      assert.equal(matches("view.ts"), false);
      assert.equal(matches(moved), true);
      assert.equal(git("show", "HEAD:symbol"), "renamed");
      assert.equal(git("show", "HEAD:caller"), "task");
      assert.equal(git("rev-parse", "origin/development"), base);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
