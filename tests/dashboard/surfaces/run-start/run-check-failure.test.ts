import assert from "node:assert/strict";
import { it } from "vitest";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { runCheckFailure } from "../../../../src/dashboard/surfaces/run-start/run-check-failure.js";

const FALLBACK = "Synthetic readiness fallback.";
const settingsFailure = (cause: unknown) => new DashboardClientError({ kind: "schema", code: "SETTINGS_READ_UNAVAILABLE", message: "synthetic settings read", cause });

it.each([
  { name: "a lost connection", cause: new DashboardClientError({ kind: "network", message: "synthetic network loss" }), message: "Relay lost the connection while checking readiness." },
  { name: "a refused response", cause: new DashboardClientError({ kind: "http", status: 503, message: "synthetic refusal" }), message: "The readiness service returned HTTP 503." },
  { name: "an unreadable document", cause: new Error("synthetic schema mismatch"), message: FALLBACK },
])("explains $name while preparing a check without naming UCSD or Duo", ({ cause, message }) => {
  assert.equal(runCheckFailure(settingsFailure(cause), FALLBACK), message);
});
