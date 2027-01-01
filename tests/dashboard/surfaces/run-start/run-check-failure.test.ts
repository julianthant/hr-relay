import assert from "node:assert/strict";
import { it } from "vitest";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { runCheckFailure } from "../../../../src/dashboard/surfaces/run-start/run-check-failure.js";

const FALLBACK = "Synthetic readiness fallback.";
const settingsFailure = (cause: unknown) => new DashboardClientError({ kind: "schema", code: "SETTINGS_READ_UNAVAILABLE", message: "synthetic settings read", cause });

it.each([
  { name: "a lost connection", cause: new DashboardClientError({ kind: "network", message: "synthetic network loss" }), message: "Relay lost the connection while checking readiness." },
  { name: "an unreadable document", cause: new Error("synthetic schema mismatch"), message: FALLBACK },
])("explains $name while preparing a check without naming UCSD or Duo", ({ cause, message }) => {
  assert.equal(runCheckFailure(settingsFailure(cause), FALLBACK), message);
});

it("keeps the HTTP status for diagnostics and hides it in Checks", () => {
  const cause = new DashboardClientError({ kind: "http", status: 503, message: "synthetic refusal" });
  assert.equal(runCheckFailure(settingsFailure(cause), FALLBACK), "Could not run checks");
  assert.equal(cause.status, 503);
});
