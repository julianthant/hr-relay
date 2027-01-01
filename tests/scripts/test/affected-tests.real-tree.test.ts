import { expect, it } from "vitest";
import { createAffectedTestsPlanner } from "../../../scripts/test/affected-tests.js";
import { ImportGraph } from "../../../scripts/test/import-graph.js";

const changedModule = "src/backend/app/composition/dashboard/notification-model.ts";
const checkpointTest = "tests/scripts/bench/dashboard-checkpoint.integration.test.ts";
const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];

type Git = ImportGraph["git"];

function replaceBlob(git: Git, tree: string, parts: readonly string[], blob: string): string {
  const [name, ...rest] = parts;
  const entries = git(["ls-tree", tree]).toString().trimEnd().split("\n").map(line => {
    const [meta = "", entry] = line.split("\t");
    if (entry !== name) return line;
    const [mode, type, id = ""] = meta.split(" ");
    return `${mode} ${type} ${rest.length > 0 ? replaceBlob(git, id, rest, blob) : blob}\t${entry}`;
  });
  return git(["mktree"], entries.join("\n") + "\n").toString().trim();
}

function commitChanging(path: string): { base: string; head: string } {
  const { git, commit } = new ImportGraph(process.cwd());
  const base = commit("HEAD");
  const content = `${git(["show", `${base}:${path}`]).toString()}\nexport const changedByFixture = 1;\n`;
  const blob = git(["hash-object", "-w", "--stdin"], content).toString().trim();
  const tree = replaceBlob(git, `${base}^{tree}`, path.split("/"), blob);
  return { base, head: git([...identity, "commit-tree", tree, "-p", base, "-m", "fixture"]).toString().trim() };
}

it("selects the dashboard checkpoint test when a module its started script imports changes", () => {
  const { base, head } = commitChanging(changedModule);
  const plan = createAffectedTestsPlanner(process.cwd(), new Set())(base, head, Infinity);

  expect(plan.shards.flat()).toContain(checkpointTest);
});

it("keeps the completed-recheck cases in a coder push that changes the write input rebuild", () => {
  const { base, head } = commitChanging("src/backend/runtime/writes/write-input-rebuild.ts");
  const plan = createAffectedTestsPlanner(process.cwd(), new Set())(base, head, 2);

  expect(plan.shards.flat()).toContain("tests/backend/runtime/execution/run-executor.completed-recheck.integration.test.ts");
});
