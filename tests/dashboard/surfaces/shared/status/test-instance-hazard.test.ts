import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { testInstanceHazardTitle, testInstanceSystems } from "../../../../../src/dashboard/surfaces/shared/status/test-instance-hazard.js";

describe("TEST-instance hazard", () => {
  it("lists only the TEST systems, in the served order", () => {
    const systems = testInstanceSystems([
      { system: "ukg", instance: "test" },
      { system: "crm", instance: "prod" },
      { system: "kuali", instance: "test" },
    ]);
    assert.deepEqual(systems, ["ukg", "kuali"]);
    assert.equal(testInstanceHazardTitle(systems), "TEST ukg, kuali: nothing reached production.");
  });
});
