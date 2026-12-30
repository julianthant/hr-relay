
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { EXPLORER_SOURCE_ROOT } from "../../../src/backend/runs/queries/explorer.js";
import { buildUiTaskLinks } from "../../../src/backend/systems/ui-task-links.js";
import { type ExplorerNodeWire } from "../../../src/models/dashboard/explorer.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { explorerQueryDeps, readFixtureExplorer } from "../../support/fixtures/explorer-seams.js";

type Wire = ReturnType<typeof readFixtureExplorer>;
type ServedWorkflow = Wire["workflows"][number];
type RuntimeNode = ReturnType<typeof descriptorRuntimeNodes>[number];
interface Counts { conditional: number; transactions: number; delegated: number }

function assertReferenceSources(wire: Wire): void {
  const referenceFields = wire.workflows.find(workflow => workflow.id === "person-lookup")
    ?.nodes.flatMap(node => node.tasks).find(task => task.taskId === "workbooks/read-reference-fields");
  assert.deepEqual(referenceFields?.contractSource,
    { state: "resolved", path: "src/models/processing/workbooks/reference-fields.ts" });
  assert.deepEqual(referenceFields?.implSource,
    { state: "resolved", path: "src/backend/processing/workbooks/tasks/compare-reference-fields.ts" });
  const referenceConflicts = wire.workflows.find(workflow => workflow.id === "i9-check-start")
    ?.nodes.flatMap(node => node.tasks).find(task => task.taskId === "workflow:i9-check-start/read-reference-conflicts");
  assert.deepEqual(referenceConflicts?.contractSource,
    { state: "resolved", path: "src/models/workflows/i9-check-start/read-reference-conflicts.ts" });
  assert.deepEqual(referenceConflicts?.implSource,
    { state: "resolved", path: "src/workflows/i9-check-start/tasks/read-reference-conflicts.ts" });
  const rosterChoice = wire.workflows.find(workflow => workflow.id === "emergency-contact")
    ?.nodes.flatMap(node => node.tasks).find(task => task.taskId === "workbooks/read-worksheet-row-choice");
  assert.deepEqual(rosterChoice?.contractSource,
    { state: "resolved", path: "src/models/processing/workbooks/read-reference.ts" });
  assert.deepEqual(rosterChoice?.implSource,
    { state: "resolved", path: "src/backend/processing/workbooks/tasks/read-reference.ts" });
}

function assertSalaryCostTransferSources(wire: Wire): void {
  const transfer = wire.workflows.find(workflow => workflow.id === "salary-cost-transfer");
  assert.ok(transfer);
  const tasks = transfer.nodes.flatMap(node => node.tasks);
  for (const taskId of ["ucpath/save-sct-draft", "ucpath/create-sct-redistribution", "ucpath/save-sct-validation", "ucpath/submit-sct"]) {
    const task = tasks.find(candidate => candidate.taskId === taskId);
    assert.deepEqual(task?.contractSource, { state: "resolved", path: "src/models/systems/ucpath/save-sct-phase.ts" }, taskId);
    assert.deepEqual(task?.implSource, { state: "resolved", path: "src/backend/systems/ucpath/tasks/save-sct-phase.ts" }, taskId);
  }
}

function assertNodeShape(node: RuntimeNode, view: ExplorerNodeWire, counts: Counts): void {
  if (node.kind === "task") {
    assert.equal(view.shape.kind, "task");
    if (view.shape.kind !== "task") throw new Error("task view mismatch");
    assert.deepEqual(view.shape.condition, node.when);
    assert.equal(view.shape.replay, node.replay);
    if (node.when !== undefined) counts.conditional += 1;
  }
  if (node.kind === "transaction") {
    counts.transactions += 1;
    assert.equal(view.shape.kind, "transaction");
    if (view.shape.kind !== "transaction") throw new Error("transaction view mismatch");
    assert.equal(view.shape.dryRun, node.dryRun);
  }
  if (node.kind === "child-run") {
    counts.delegated += 1;
    assert.deepEqual(view.shape, {
      kind: "child-run", edgeId: String(node.edgeId), targetWorkflowId: node.target.id, cardinality: node.cardinality,
      await: node.await, join: node.join, onChildFailed: node.policy.onChildFailed,
      cascadeCancel: node.policy.cascadeCancel, afterChildRetry: node.policy.afterChildRetry, visibility: node.policy.visibility,
    });
  }
}

function assertSourcesResolve(workflowId: string, served: ServedWorkflow): void {
  for (const source of [served.sources.descriptor, served.sources.module, ...served.nodes.flatMap(n => n.tasks.flatMap(t => [t.contractSource, t.implSource]))]) {
    assert.equal(source.state, "resolved", `${workflowId}: ${JSON.stringify(source)}`);
    if (source.state === "resolved") assert.ok(existsSync(join(EXPLORER_SOURCE_ROOT, source.path)), source.path);
  }
  for (const scenario of served.scenarios) {
    assert.equal(scenario.source.state, "unresolved");
    if (scenario.source.state !== "unresolved") throw new Error("scenario source must remain absent");
    assert.ok(scenario.source.reason.length > 0);
  }
}

function assertTaskLinks(served: ServedWorkflow, uiTaskLinks: ReturnType<typeof buildUiTaskLinks>): void {
  for (const task of served.nodes.flatMap(n => n.tasks)) {
    assert.deepEqual(task.ui.map(link => link.catalogId).sort(), uiTaskLinks
      .filter(link => link.taskUses.includes(task.taskId)).map(link => link.id).sort());
  }
}

function assertWorkflow(served: ServedWorkflow, nodes: readonly RuntimeNode[], counts: Counts): void {
  assert.deepEqual(served.nodes.map(n => n.id), nodes.map(n => n.id));
  assert.deepEqual(served.edges.filter(e => e.kind === "depends-on"), nodes.flatMap(n => n.dependsOn.map(from => ({ from, to: n.id, kind: "depends-on" }))));
  for (const node of nodes) {
    const view: ExplorerNodeWire | undefined = served.nodes.find(n => n.id === node.id);
    assert.ok(view);
    assertNodeShape(node, view, counts);
  }
}

describe("Explorer registered graph and service acceptance", () => {
  it("attributes Smart HR setup to both prepare tasks and isolates Delete Selected", () => {
    const links = buildUiTaskLinks();
    for (const id of [
      "ucpath.smart-hr.setup",
      "ucpath.smart-hr.setup-ready",
      "ucpath.smart-hr.template-input",
      "ucpath.smart-hr.transaction-date-input",
      "ucpath.smart-hr.create-transaction-button",
    ]) {
      assert.deepEqual(links.find(link => link.id === id)?.taskUses,
        ["ucpath/stage-termination", "ucpath/stage-pending-termination-sweep"], id);
    }
    assert.deepEqual(links.find(link => link.id === "ucpath.smart-hr.delete-selected-button")?.taskUses,
      ["ucpath/delete-pending-terminations"]);
  });

  it("matches each runtime dependency, condition and dry-run boundary and resolves all printed sources", async () => {
    const query = explorerQueryDeps(manualClock(new Date("2026-09-13T10:00:00Z")), FingerprintSchema.parse("b".repeat(64)));
    const wire = readFixtureExplorer(query);
    const uiTaskLinks = buildUiTaskLinks();
    assert.deepEqual(wire.workflows.map(w => w.id), query.modules.map(m => m.descriptor.id));
    const counts: Counts = { conditional: 0, transactions: 0, delegated: 0 };
    assertReferenceSources(wire);
    assertSalaryCostTransferSources(wire);
    for (const module of query.modules) {
      const served = wire.workflows.find(w => w.id === module.descriptor.id);
      assert.ok(served);
      assertWorkflow(served, descriptorRuntimeNodes(module.descriptor), counts);
      assertSourcesResolve(module.descriptor.id, served);
      assertTaskLinks(served, uiTaskLinks);
    }
    assert.ok(counts.conditional > 0 && counts.transactions > 0 && counts.delegated > 0, "must exercise actual conditional, transaction and delegation nodes");
  });
});
