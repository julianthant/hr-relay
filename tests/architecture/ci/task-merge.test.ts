import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { expression, job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const { checks } = workflowSources;

it("merges the same development revision before each fast task proof", () => {
  const changes = job(checks, "changes");
  assert.ok(changes.includes("development: ${{ steps.merge.outputs.development }}"));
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
    writeFileSync(join(cwd, "symbol"), "old");
    git("add", "symbol");
    git("commit", "-qm", "base");
    writeFileSync(join(cwd, "symbol"), "renamed");
    git("commit", "-qam", "rename");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", "HEAD^");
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
      assert.equal(git("show", "HEAD:symbol"), "renamed");
      assert.equal(git("show", "HEAD:caller"), "task");
      assert.equal(git("rev-parse", "origin/development"), base);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
