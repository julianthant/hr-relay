import assert from "node:assert/strict";
import { it } from "vitest";
import { checkpoint, withOwnedTemp } from "../../support/helpers/scripts/dashboard-checkpoint.js";

it("stops before timing when the seeded store lacks a screen's run, and removes the store", () => withOwnedTemp(async root => {
  await assert.rejects(checkpoint(root, ["--tsx", "--runs", "1", "--seed-runs", "4", "--seed-paused", "4"]), { stderr: /checkpoint-logs-run-missing/u });
}), 480_000);
