import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { it } from "vitest";
import { gitInCheckout, initGitCheckout } from "../../support/helpers/checkout-git.js";
import { startOwnedChild } from "../../support/helpers/owned-child.js";
import { expression, job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const changes = job(workflowSources.checks, "changes");
function mergeStep() {
  const step = changes.match(/- &task-merge\n((?: {8}[^\n]*\n)+)/u)?.[1];
  assert.ok(step);
  return step;
}

it("merges the same development revision before each fast task proof", () => {
  assert.ok(changes.includes("development: ${{ steps.merge.outputs.development }}"));
  const filter = changes.match(/id: filter\n([\s\S]*?)predicate-quantifier:/u)?.[1];
  assert.ok(filter);
  assert.ok(filter.includes("base: ${{ steps.merge.outputs.development }}"));
  assert.ok(filter.includes("ref: ${{ steps.merge.outputs.merged }}"));
  const step = mergeStep();
  const condition = step.match(/\n {8}if: (.+)/u)?.[1];
  assert.ok(condition);
  const push = { event_name: "push", ref_name: "task/ci/demo" };
  assert.equal(expression(condition, {}, push, "fast"), true);
  assert.equal(expression(condition, {}, { ...push, event_name: "pull_request" }, "fast"), false);
  assert.equal(expression(condition, {}, push, "release"), false);
  assert.ok(step.includes("needs.changes.outputs.development"));
  for (const name of ["lint", "static", "privacy", "red-on-base", "ubuntu", "smoke"]) {
    const body = job(workflowSources.checks, name);
    assert.ok(body.includes("needs: changes"), name);
    assert.match(body, /actions\/checkout@v7[\s\S]*?- \*task-merge\n +- (?:uses: actions\/setup-node|name: Select the source-size baseline)/u);
  }
});

it.each([false, true])("checks out development with the task edits or reports a conflict (conflict=%s)", async conflict => {
  const script = mergeStep().match(/run: \|\n([\s\S]+)/u)?.[1];
  assert.ok(script);
  const cwd = initGitCheckout("fixture");
  const git = (...args: string[]) => gitInCheckout(cwd, args);
  try {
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
    const owned = await startOwnedChild({
      command: "bash",
      args: ["-c", `cd "$1" || exit 2
        DEVELOPMENT="$2" GITHUB_STEP_SUMMARY=summary GITHUB_OUTPUT=output bash -e -c "$3" >log 2>&1
        echo "$?"
        read -r hold`, "merge", cwd, base, script],
      readyMs: 5000,
      stopMs: 200,
      async ready(child, signal) {
        const status: unknown = (await once(child.stdout, "data", { signal }))[0];
        assert.equal(String(status).trim(), conflict ? "1" : "0", readFileSync(join(cwd, "log"), "utf8"));
      },
    });
    await owned.stop();
    assert.ok(readFileSync(join(cwd, "summary"), "utf8").includes(base));
    if (conflict) assert.match(readFileSync(join(cwd, "log"), "utf8"), /::error::.*merge development/iu);
    else {
      const output = readFileSync(join(cwd, "output"), "utf8");
      const merged = git("rev-parse", "HEAD");
      assert.equal(output, `development=${base}\nmerged=${merged}\n`);
      assert.equal(git("show", `${merged}:${moved}`), "edited");
      assert.equal(git("diff", "--name-only", "-z", base, merged), `caller\0${moved}\0`);
      const smoke = changes.match(/\n {12}smoke:\n((?: {14}- '[^'\n]+'\n)+)/u)?.[1];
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
