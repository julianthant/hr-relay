import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { it, vi } from "vitest";
import * as reviewSpec from "../../../../src/backend/runs/queries/explorer-review-spec.js";
import { EXPLORER_SOURCE_ROOT, buildWorkflowExplorer, registerExplorerCatalog } from "../../../../src/backend/runs/queries/explorer.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { explorerQueryDeps } from "../../../support/fixtures/explorer-seams.js";

const HASH = FingerprintSchema.parse("f".repeat(64));
const deps = () => explorerQueryDeps(manualClock(new Date("2026-08-09T12:00:00.000Z")), HASH);

it("builds the served catalog one workflow per turn with the same document as the whole build", async () => {
  const input = deps();
  const build = vi.spyOn(reviewSpec, "buildExplorerReviewSpec");
  let turns = 0;
  const catalog = await registerExplorerCatalog(input, async () => {
    turns += 1;
    assert.equal(build.mock.calls.length, turns);
  }).finally(() => { build.mockRestore(); });
  const document = buildWorkflowExplorer(input);
  const whole = JSON.stringify(document);
  assert.equal(turns, input.modules.length);
  assert.equal(catalog.body, whole);
  assert.equal(catalog.etag, `"${document.buildId}-${createHash("sha256").update(whole).digest("base64url")}"`);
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
