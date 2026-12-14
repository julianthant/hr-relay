import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAffectedTestsPlanner } from "../../../scripts/test/affected-tests.js";

const changedModule = "src/backend/app/composition/dashboard/notification-model.ts";
const checkpointTest = "tests/scripts/bench/dashboard-checkpoint.integration.test.ts";

function commitChanging(path: string): { base: string; head: string } {
  const scratch = mkdtempSync(join(tmpdir(), "affected-real-tree-"));
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(scratch, "index"),
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  const git = (args: string[], input?: string) => execFileSync("git", args, { env, input, encoding: "utf8" }).trim();
  try {
    const base = git(["rev-parse", "HEAD"]);
    const blob = git(["hash-object", "-w", "--stdin"], `${git(["show", `${base}:${path}`])}\nexport const changedByFixture = 1;\n`);
    git(["read-tree", base]);
    git(["update-index", "--cacheinfo", `100644,${blob},${path}`]);
    return { base, head: git(["commit-tree", git(["write-tree"]), "-p", base, "-m", "fixture"]) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

it("selects the dashboard checkpoint test when a module its started script imports changes", () => {
  const { base, head } = commitChanging(changedModule);
  const plan = createAffectedTestsPlanner(process.cwd(), new Set())(base, head, Infinity);

  expect(plan.shards.flat()).toContain(checkpointTest);
});
