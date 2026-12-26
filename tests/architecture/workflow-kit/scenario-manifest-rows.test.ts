import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { DECLARED_SCENARIO_MANIFEST } from "../../../src/workflow-kit/validation/scenario-execution.js";

const EXPECTED_DIGEST = "64e3f97f462be3bdd460750e7ddd79a80c806cc949b2c712d6ed69b2d9583849";

function assertPinnedRows(rows: typeof DECLARED_SCENARIO_MANIFEST): void {
  assert.equal(rows.length, 178, "scenario manifest row count changed");

  const ids = rows.map(({ scenarioId }) => scenarioId);
  assert.equal(new Set(ids).size, ids.length, "scenario manifest contains a duplicate ID");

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
