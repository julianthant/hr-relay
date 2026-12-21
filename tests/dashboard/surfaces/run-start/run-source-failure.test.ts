import assert from "node:assert/strict";
import { it } from "vitest";
import { DashboardClientError, httpError } from "../../../../src/dashboard/client/errors.js";
import { RerunSourceRefusal, sourceFailure } from "../../../../src/dashboard/surfaces/run-start/run-source-failure.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../src/models/failures/error-catalog.js";

const text = (code: "RERUN_SOURCE_READ_FAILED" | "RERUN_SOURCE_INPUT_PROTECTED") => formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;

it.each([
  ["a reply outside the contract", httpError(500, "<html>"), text("RERUN_SOURCE_READ_FAILED"), true],
  ["a lost connection", new DashboardClientError({ kind: "network", message: "fetch failed", retryable: true }), text("RERUN_SOURCE_READ_FAILED"), true],
  ["an unexpected throw", new Error("RERUN_WORKFLOW_UNAVAILABLE"), text("RERUN_SOURCE_READ_FAILED"), true],
  ["a refusal code", new Error("Rerun unavailable: gone"), text("RERUN_SOURCE_READ_FAILED"), true],
  ["protected source input", new Error(text("RERUN_SOURCE_INPUT_PROTECTED")), text("RERUN_SOURCE_INPUT_PROTECTED"), false],
  ["a contract failure", httpError(409, { state: "error", code: "RUN_VERSION_CHANGED", message: "This run changed.", retryable: false }), "This run changed.", false],
])("turns %s into one operator sentence", (_name, caught, message, retryable) => {
  assert.deepEqual(sourceFailure(caught), { message, retryable });
});

it.each([
  ["source-stale", "Reopen Rerun from the current Queue row because the earlier run changed — Couldn't read the earlier run."],
  ["source-invalid", "Use Start run because the earlier run’s source could not be verified."],
  ["source-ineligible", "This run isn't eligible for Rerun."],
] as const)("shows specific guidance for %s without Retry", (code, message) => {
  assert.deepEqual(sourceFailure(new RerunSourceRefusal(code)), { message, retryable: false });
});
