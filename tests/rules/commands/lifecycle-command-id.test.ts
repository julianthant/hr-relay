import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { descendantPauseCommandId, lifecycleCommandId, stopPauseCommandId } from "../../../src/rules/commands/lifecycle-command-id.js";

type TreeRun = Readonly<{ envelope: Readonly<{ runId: string; parent?: Readonly<{ runId: string }> }> }>;

const tree = (edges: Readonly<Record<string, string | undefined>>) => new Map<string, TreeRun>(Object.entries(edges).map(([runId, parent]) =>
  [runId, { envelope: parent === undefined ? { runId } : { runId, parent: { runId: parent } } }]));
const rootPause = (stopId: string) => (rootRunId: string) => lifecycleCommandId("shutdown-pause", { stopId, runId: rootRunId });
const derive = (runs: ReadonlyMap<string, TreeRun>, runId: string, stopId = "stop-1") => {
  const run = runs.get(runId);
  assert.ok(run);
  return stopPauseCommandId(rootPause(stopId), run, id => runs.get(id));
};

describe("stopPauseCommandId", () => {
  const runs = tree({ root: undefined, child: "root", grandchild: "child" });

  it("gives the root the stop's own pause ID", () => {
    assert.equal(derive(runs, "root"), rootPause("stop-1")("root"));
  });

  it.each(["child", "grandchild"])("derives the %s pause from its root's pause ID", runId => {
    assert.equal(derive(runs, runId), descendantPauseCommandId(rootPause("stop-1")("root"), runId));
  });

  it("gives each stop distinct descendant pause IDs", () => {
    assert.notEqual(derive(runs, "child", "stop-1"), derive(runs, "child", "stop-2"));
  });

  it.each([
    ["a missing parent", tree({ child: "root" }), "child"],
    ["a parent cycle", tree({ a: "b", b: "a" }), "a"],
  ])("refuses %s", (_case, broken, runId) => {
    assert.throws(() => derive(broken, runId), /stop-pause-parent-unavailable/u);
  });
});
