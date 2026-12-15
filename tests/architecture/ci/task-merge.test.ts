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

it("installs the merged task dependencies from the npm cache before planning", () => {
  assert.deepEqual(changes.match(/run: npm ci.*$/gmu), ["run: npm ci --prefer-offline --no-audit --fund=false"]);
  assert.ok(changes.indexOf("run: npm ci") < changes.indexOf("scripts/test/ci-plan.ts"));
});

it("merges the same development revision before each fast task proof", () => {
  assert.ok(changes.includes("DEVELOPMENT: ${{ inputs.development }}"));
  assert.ok(changes.includes("run: bash scripts/ci/task-merge.sh"));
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
  for (const name of ["changes", "lint", "static", "privacy", "red-on-base", "ubuntu", "smoke"]) {
    const checkout = job(workflowSources.checks, name);
    const depth = checkout.match(/fetch-depth: (.+)/u)?.[1];
    assert.ok(depth);
    assert.equal(String(expression(depth, {}, push, "fast")), "0", name);
    const objectFilter = checkout.match(/\n {10}filter: (.+)/u)?.[1];
    if (objectFilter) assert.equal(expression(objectFilter, {}, push, "fast"), "", name);
  }
  for (const name of ["lint", "static", "privacy", "red-on-base", "ubuntu", "smoke"]) {
    const body = job(workflowSources.checks, name);
    assert.ok(body.includes("needs: changes"), name);
    assert.match(body, /actions\/checkout@v7[\s\S]*?- \*task-merge\n +- (?:uses: actions\/setup-node|name: Select the source-size baseline)/u);
  }
});

it("uses complete checkouts for the package selector, companion proofs and verifier", () => {
  const { development } = workflowSources;
  const paths = job(development, "package-paths");
  assert.ok(paths.includes("development: ${{ steps.merge.outputs.development }}"));
  assert.ok(paths.includes("DEVELOPMENT: origin/development"));
  assert.ok(paths.includes("run: bash scripts/ci/task-merge.sh"));
  const docs = job(development, "docs");
  assert.ok(docs.includes("DEVELOPMENT: ${{ needs.package-paths.outputs.development }}"));
  assert.ok(docs.includes("run: bash scripts/ci/task-merge.sh"));
  assert.ok(docs.includes("shell: bash"));
  for (const name of ["docs", "package-paths", "mac-package", "mac-update-pair", "windows", "development"]) {
    const body = job(development, name);
    assert.match(body, /actions\/checkout@v7\n +with:\n +fetch-depth: 0\n +persist-credentials: false/u);
    assert.doesNotMatch(body, /\n +(?:filter|sparse-checkout):/u);
    if (name !== "package-paths") {
      assert.ok(body.includes("package-paths"));
      assert.match(body, /- (?:&task-merge[\s\S]+?run: bash scripts\/ci\/task-merge.sh|\*task-merge)\n +- uses: actions\/setup-node/u);
    }
  }
});

it.each(["clean", "conflict", "missing", "locked"])("merges independent edits and diagnoses %s checkout", async scenario => {
  const script = readFileSync(new URL("../../../scripts/ci/task-merge.sh", import.meta.url), "utf8");
  const conflict = scenario === "conflict";
  const cwd = initGitCheckout("fixture");
  const git = (...args: string[]) => gitInCheckout(cwd, args);
  try {
    const moved = "src/dashboard/view.ts";
    writeFileSync(join(cwd, "view.ts"), "original");
    writeFileSync(join(cwd, "symbol"), "old");
    const inventory = join(cwd, "inventory");
    writeFileSync(inventory, "first\nsecond\nthird\n");
    git("add", "symbol", "view.ts", "inventory");
    git("commit", "-qm", "base");
    mkdirSync(join(cwd, "src/dashboard"), { recursive: true });
    git("mv", "view.ts", moved);
    writeFileSync(join(cwd, "symbol"), "renamed");
    writeFileSync(inventory, "development\nsecond\nthird\n");
    git("commit", "-qam", "rename");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", "HEAD^");
    writeFileSync(join(cwd, "view.ts"), "edited");
    writeFileSync(join(cwd, conflict ? "symbol" : "caller"), "task");
    writeFileSync(inventory, "first\nsecond\ntask\n");
    git("add", ".");
    git("commit", "-qm", "task");
    git("update-ref", "refs/remotes/origin/development", "HEAD");
    if (scenario === "locked") writeFileSync(join(cwd, ".git/index.lock"), "");
    const owned = await startOwnedChild({
      command: "bash",
      args: ["-c", `cd "$1" || exit 2
        DEVELOPMENT="$2" GITHUB_STEP_SUMMARY=summary GITHUB_OUTPUT=output bash -e -c "$3" >log 2>&1
        echo "$?"
        read -r hold`, "merge", cwd, scenario === "missing" ? "f".repeat(40) : base, script],
      readyMs: 5000,
      stopMs: 200,
      async ready(child, signal) {
        const status: unknown = (await once(child.stdout, "data", { signal }))[0];
        assert.equal(String(status).trim(), scenario === "clean" ? "0" : "1", readFileSync(join(cwd, "log"), "utf8"));
      },
    });
    await owned.stop();
    const log = readFileSync(join(cwd, "log"), "utf8");
    if (scenario === "missing" || scenario === "locked") {
      assert.match(log, scenario === "missing" ? /::error::.*commit unavailable/iu : /::error::.*Git failed/iu);
      assert.doesNotMatch(log, /merge development into/iu);
      return;
    }
    assert.ok(readFileSync(join(cwd, "summary"), "utf8").includes(base));
    assert.equal(readFileSync(inventory, "utf8"), "development\nsecond\ntask\n");
    if (conflict) {
      assert.match(log, /CONFLICT .*symbol/u);
      assert.match(log, /::error::.*merge development/iu);
    } else {
      const output = readFileSync(join(cwd, "output"), "utf8");
      const merged = git("rev-parse", "HEAD");
      assert.equal(output, `development=${base}\nmerged=${merged}\n`);
      assert.equal(git("show", `${merged}:${moved}`), "edited");
      assert.equal(git("diff", "--name-only", "-z", base, merged), `caller\0inventory\0${moved}\0`);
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
