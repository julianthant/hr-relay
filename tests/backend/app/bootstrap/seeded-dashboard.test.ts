import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { seededClosureCode, runEphemeralSeeded } from "../../../../src/backend/app/bootstrap/seeded-dashboard.js";

it("refuses a relative store before binding ephemeral seeded ports", async () => {
  await assert.rejects(runEphemeralSeeded("relative-store"), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
});

describe("seeded closure", () => {
  it("exits after a proved closure and exits non-zero when closure fails", async () => {
    assert.equal(await seededClosureCode(Promise.resolve()), 0);
    assert.equal(await seededClosureCode(Promise.reject(new Error("dashboard-seeded-closure-unproved"))), 1);
  });
});
