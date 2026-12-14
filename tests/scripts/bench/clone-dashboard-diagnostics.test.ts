import { expect, it } from "vitest";
import { dashboardFailureCauses } from "../../../scripts/bench/clone-dashboard-diagnostics.js";

it("reports each seeded dashboard failure once across nested causes and aggregate members without exposing credentials", () => {
  const lane = Object.assign(new Error("dashboard read lane exit unobserved: model"), { code: "ETIMEDOUT" });
  const delivery = new Error("delivery refused token=private", { cause: lane });
  const shutdown = new AggregateError([lane, delivery], "dashboard read lane closure unproved", { cause: lane });
  const custody = Object.assign(new Error("custody uncertain", { cause: shutdown }), { code: "RUNTIME_CUSTODY_UNCERTAIN" });
  lane.cause = custody;
  expect(dashboardFailureCauses(custody)).toEqual([
    { code: "RUNTIME_CUSTODY_UNCERTAIN", message: "custody uncertain" },
    { code: "INTERNAL_FAILURE", message: "dashboard read lane closure unproved" },
    { code: "ETIMEDOUT", message: "dashboard read lane exit unobserved: model" },
    { code: "INTERNAL_FAILURE", message: "delivery refused token=[removed]" },
  ]);
});
