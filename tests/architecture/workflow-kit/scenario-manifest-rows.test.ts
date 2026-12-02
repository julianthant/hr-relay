import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { DECLARED_SCENARIO_MANIFEST } from "../../../src/workflow-kit/validation/scenario-execution.js";

const EXPECTED_DIGEST = "83a0dbbc8edc841bf7be7aae34a10bf0196957e651ff9f6bc9f0062f51f79dc9";

function assertPinnedRows(rows: typeof DECLARED_SCENARIO_MANIFEST): void {
  assert.equal(rows.length, 166, "scenario manifest row count changed");

  // Both existing files remain pinned while #1569 resolves the shared ID.
  const ids = rows.map(({ scenarioId }) => scenarioId).filter((id) => id !== "workbooks/read-reference");
  assert.equal(new Set(ids).size, ids.length, "scenario manifest contains an unexpected duplicate ID");

  const pairs = rows.map(({ scenarioId, file }) => JSON.stringify([scenarioId, file])).sort();
  const digest = createHash("sha256").update(pairs.join("\n")).digest("hex");
  assert.equal(digest, EXPECTED_DIGEST, "scenario ID-to-file pairs changed");
}

test("pins the declared scenario manifest rows independent of declaration order", () => {
  assertPinnedRows(DECLARED_SCENARIO_MANIFEST);
  assertPinnedRows([...DECLARED_SCENARIO_MANIFEST].reverse());
});

test("rejects a dropped scenario row", () => {
  assert.throws(() => assertPinnedRows(DECLARED_SCENARIO_MANIFEST.slice(1)), /row count changed/u);
});

test("rejects a scenario row repointed to another file", () => {
  const [first, ...rest] = DECLARED_SCENARIO_MANIFEST;
  assert.ok(first);
  const repointed = { ...first, file: "tests/scenario/repointed.scenario.test.ts" };
  assert.throws(() => assertPinnedRows([repointed, ...rest]), /ID-to-file pairs changed/u);
});

test.todo("maps workbooks/read-reference to one file (#1569)");
