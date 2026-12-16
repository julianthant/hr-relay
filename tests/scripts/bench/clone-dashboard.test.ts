import { expect, it } from "vitest";
import { CloneDashboardReadySchema, serveCloneDashboard } from "../../../scripts/bench/clone-dashboard.js";

it("refuses a dashboard launch without a valid disposable clone", async () => {
  await expect(serveCloneDashboard(".")).rejects.toThrow("bench-dashboard-clone-required");
});

it("refuses a seeded store outside the temporary directory", async () => {
  await expect(serveCloneDashboard("/relay-bench-seeded-abc")).rejects.toThrow("bench-dashboard-clone-required");
});

it("requires the dashboard child to report its assigned port", () => {
  expect(CloneDashboardReadySchema.safeParse({ type: "hrauto-dashboard-ready" }).success).toBe(false);
  expect(CloneDashboardReadySchema.safeParse({ type: "hrauto-dashboard-ready", port: 0 }).success).toBe(false);
  expect(CloneDashboardReadySchema.parse({ type: "hrauto-dashboard-ready", port: 53321 }).port).toBe(53321);
});
