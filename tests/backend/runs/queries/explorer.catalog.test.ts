import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { it, vi } from "vitest";
import * as reviewSpec from "../../../../src/backend/runs/queries/explorer-review-spec.js";
import { EXPLORER_SOURCE_ROOT, buildWorkflowExplorer, registerExplorerCatalog } from "../../../../src/backend/runs/queries/explorer.js";
import { WorkflowExplorerWireSchema } from "../../../../src/models/dashboard/explorer.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { explorerQueryDeps } from "../../../support/fixtures/explorer-seams.js";

const HASH = FingerprintSchema.parse("f".repeat(64));
const deps = () => explorerQueryDeps(manualClock(new Date("2026-08-09T12:00:00.000Z")), HASH);

it("yields during the first workflow and preserves the complete ordered catalog", async () => {
  const input = deps();
  const build = vi.spyOn(reviewSpec, "buildExplorerReviewSpec");
  const completedByTurn: number[] = [];
  const catalog = await registerExplorerCatalog(input, async () => {
    completedByTurn.push(build.mock.calls.length);
  }).finally(() => { build.mockRestore(); });
  const document = buildWorkflowExplorer(input);
  const whole = JSON.stringify(document);
  assert.ok(completedByTurn.filter(count => count === 0).length >= 2);
  assert.deepEqual([...new Set(completedByTurn)], Array.from({ length: input.modules.length + 1 }, (_, count) => count));
  assert.equal(catalog.body, whole);
  assert.equal(catalog.etag, `"${document.buildId}-${createHash("sha256").update(whole).digest("base64url")}"`);
});

it("registers a fictional employee ID on the read-only Process EID transaction page", async () => {
  const catalog = await registerExplorerCatalog(deps(), async () => {});
  const { workflows } = WorkflowExplorerWireSchema.parse(JSON.parse(catalog.body));
  const lookup = workflows.find(workflow => workflow.id === "process-eid-row");
  assert.ok(lookup);
  const page = lookup.reviewSpec.steps.flatMap(step => step.blocks).find(block => block.kind === "card" && block.id === "transaction-lookup");
  assert.ok(page?.kind === "card" && page.mode === "read");
  assert.equal(page.rows.find(row => row.id === "employee-id")?.value, "10000001");
});

it("refuses a task that no module store implements and no pending binding tracks", () => {
  const input = deps();
  const first = input.modules[0];
  assert.ok(first);
  assert.throws(() => buildWorkflowExplorer({ ...input, modules: [{ ...first, stores: [] }], pendingImplBindings: { ...input.pendingImplBindings, tasks: [] } }),
    /workflow explorer cannot place \S+: no module store implements it and src\/backend\/app\/registries\/pending-impl-bindings\.json does not track it/u);
});

it("reads Explorer source evidence from the executing module tree", () => {
  assert.equal(EXPLORER_SOURCE_ROOT, resolve(import.meta.dirname, "..", "..", "..", ".."));
});
