import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { DashboardErrorReportSchema, debugFailureOutcome, debugFailureOutcomes, diagnosticRequestRoute } from "../../../src/models/events/debug-report.js";
import { buildPreflightReport, requiredPreflightChecks } from "../../../src/models/preflight/preflight.js";
import { manualClock } from "../../../src/rules/time/clock.js";

describe("metadata-only failure reports", () => {
  it("keeps an expected readiness 200 on the preflight route distinct from failed or malformed reads", () => {
    const report = buildPreflightReport({ configFingerprint: "a".repeat(64), requestedCapabilities: ["dashboard.serve"],
      clock: manualClock(new Date("2026-11-04T00:00:00Z")),
      observations: requiredPreflightChecks(["dashboard.serve"]).map(check => ({ check, state: "healthy", summary: "Fixture healthy" })) });
    const route = "/api/v1/preflight";
    const expired = { state: "unavailable", code: "PREFLIGHT_EVIDENCE_EXPIRED", reason: "Readiness expired.", lastCompleted: report };
    const missing = { state: "unavailable", code: "PREFLIGHT_EVIDENCE_MISSING", reason: "Preflight evidence is unavailable for this exact scope; re-check readiness." };
    const stale = { state: "unavailable", code: "PREFLIGHT_EVIDENCE_STALE", reason: "Run prerequisites changed; re-check readiness." };
    const sample = { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: "The sample dashboard is read-only." };
    for (const body of [expired, missing, stale, sample]) {
      assert.equal(debugFailureOutcome(body, 200, route), undefined);
      assert.equal(debugFailureOutcomes(body, 200, route).length, 0);
      assert.equal(debugFailureOutcome(body, 200, "/api/v1/settings")?.reason, "operation-failed");
    }
    assert.equal(debugFailureOutcome(missing, 200, "/api/v1/preflight/rerun")?.reason, "operation-failed");
    assert.equal(debugFailureOutcome(missing, 200)?.reason, "operation-failed");
    const expiredWithoutReport = { state: "unavailable", code: "PREFLIGHT_EVIDENCE_EXPIRED", reason: "Readiness expired." };
    assert.deepEqual(debugFailureOutcome(expiredWithoutReport, 200, route), { code: "PREFLIGHT_EVIDENCE_EXPIRED", reason: "readiness-report-missing" });
    assert.deepEqual(debugFailureOutcome({ state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Preflight report reader is unavailable." }, 200, route),
      { code: "PREFLIGHT_READ_FAILED", reason: "operation-failed" });
    assert.deepEqual(debugFailureOutcome({ state: "unavailable", reason: "Storage could not be read." }, 200, route),
      { code: "DASHBOARD_READ_FAILED", reason: "readiness-code-missing" });
    for (const body of [{ ...expired, lastCompleted: {} }, { ...expired, code: "PRIVATE_CODE" }, { state: "error" }, "PRIVATE_BODY"]) {
      assert.deepEqual(debugFailureOutcome(body, 200, route), { code: "DASHBOARD_READ_FAILED", reason: "response-contract-invalid" });
    }
    assert.equal(debugFailureOutcome({ state: "present", report }, 200, route), undefined);
    assert.equal(debugFailureOutcome(expired, 503, route)?.reason, "operation-failed");
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const appliedVector = { state: "vector", bulkCommandId: id, type: "pause", requestedCount: 1,
      results: [{ outcome: "applied", runId: id, commandId: id, replayed: false, detail: "Paused." }] };
    assert.deepEqual(debugFailureOutcomes(appliedVector, 200), []);
    assert.deepEqual(debugFailureOutcomes(appliedVector, 200, route), [{ code: "DASHBOARD_READ_FAILED", reason: "response-contract-invalid" }]);
  });
  it("recognizes refusals and unknown results even on HTTP 200", () => {
    assert.deepEqual(debugFailureOutcome({ state: "refused", code: "PROFILE_SESSION_STALE", name: "PRIVATE_NAME" }),
      { code: "PROFILE_SESSION_STALE", reason: "operation-refused" });
    assert.equal(debugFailureOutcome({ state: "unknown" })?.reason, "outcome-unknown");
    assert.equal(debugFailureOutcome({ state: "applied" }), undefined);
    assert.equal(debugFailureOutcome({ state: "error", code: "PRIVATE_CODE" })?.code, "DASHBOARD_READ_FAILED");
    assert.equal(debugFailureOutcome("PRIVATE_BODY", 503)?.reason, "response-contract-invalid");
    assert.deepEqual(debugFailureOutcome({ detail: "PRIVATE_DETAIL" }, 503, "/api/v1/workbooks"), { code: "DASHBOARD_READ_FAILED", reason: "response-contract-invalid" });
    assert.deepEqual(debugFailureOutcome({ state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: "busy", retryable: true }, 503, "/api/v1/workbooks")?.reason, "operation-failed");
  });
  it("keeps request values out of diagnostic routes", () => {
    assert.equal(diagnosticRequestRoute("/api/v1/runs/PRIVATE_NAME/ocr?eid=PRIVATE_EID#token=PRIVATE_TOKEN"), "/api/v1/runs");
    assert.equal(diagnosticRequestRoute("/api/v1/PRIVATE_NAME/PRIVATE_EID"), "/api/v1");
    assert.equal(diagnosticRequestRoute("/api/v1/dashboard?day=2026-11-07"), "/api/v1/dashboard");
  });
  it("records failed bulk children by command identity and warns when remote revocation is unconfirmed", () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    assert.deepEqual(debugFailureOutcomes({ state: "vector", bulkCommandId: id, type: "pause", requestedCount: 1,
      results: [{ outcome: "refused", runId: id, commandId: id, code: "invalid-state", detail: "PRIVATE_NAME" }] }),
    [{ code: "invalid-state", reason: "operation-refused", correlationId: id }]);
    assert.deepEqual(debugFailureOutcomes({ state: "signed-out", remoteRevocation: "unconfirmed" }),
      [{ code: "CHATGPT_AUTH_UNAVAILABLE", reason: "remote-revocation-unconfirmed" }]);
  });
  it.each([
    ["refused", "operation-refused"],
    ["unknown", "outcome-unknown"],
  ])("reports %s worker startup for a single applied bulk child", (state, reason) => {
    const bulkCommandId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const commandId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const code = "RUN_QUEUED_WORKER_UNAVAILABLE";
    const workerStartup = { state, code, message: "Run queued.", detail: "Private detail" };
    assert.deepEqual(debugFailureOutcomes({ state: "vector", bulkCommandId, type: "resume", requestedCount: 1,
      results: [{ outcome: "applied", runId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", commandId, replayed: false, detail: "Recorded", workerStartup }] }),
    [{ code, reason, correlationId: commandId }]);
  });
  it("keeps bulk startup failures in child order alongside command refusals", () => {
    const bulkCommandId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const first = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const second = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const third = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const fourth = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const startupId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const code = "RUN_QUEUED_WORKER_UNAVAILABLE";
    const startup = { code, message: "Run queued.", detail: "Private detail" };
    const applied = { outcome: "applied", replayed: false, detail: "Recorded" };
    assert.deepEqual(debugFailureOutcomes({ state: "vector", bulkCommandId, type: "resume", requestedCount: 4, results: [
      { ...applied, runId: first, commandId: first, workerStartup: { ...startup, state: "unknown", commandId: startupId } },
      { ...applied, runId: second, commandId: second },
      { outcome: "refused", runId: third, commandId: third, code: "invalid-state", detail: "Unavailable" },
      { ...applied, runId: fourth, commandId: fourth, replayed: true, workerStartup: { ...startup, state: "refused" } },
    ] }), [
      { code, reason: "outcome-unknown", correlationId: startupId },
      { code: "invalid-state", reason: "operation-refused", correlationId: third },
      { code, reason: "operation-refused", correlationId: fourth },
    ]);
  });
  it("retains refused and uncertain worker startup diagnostics after a committed enqueue", () => {
    const commandId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    for (const state of ["refused", "unknown"] as const) {
      const response = { state: "applied", commandId, affectedTargets: [{ family: "run", runId: commandId }],
        workerStartup: { state, code: "RUN_QUEUED_WORKER_UNAVAILABLE", message: "Run queued. Do not start again.", detail: "Fixture refusal.", commandId: childId } };
      assert.deepEqual(debugFailureOutcomes(response, 200), [{ code: "RUN_QUEUED_WORKER_UNAVAILABLE",
        reason: state === "unknown" ? "outcome-unknown" : "operation-refused", correlationId: childId }]);
    }
  });
});

describe("dashboard report run identity", () => {
  const report = { reportId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", clientId: "browser", release: "test",
    route: "/", surface: "app", code: "DASHBOARD_UNHANDLED_ERROR", message: "Synthetic failure" };
  it("accepts an optional run UUID and rejects malformed or unknown fields", () => {
    assert.equal(DashboardErrorReportSchema.safeParse(report).success, true);
    assert.equal(DashboardErrorReportSchema.parse({ ...report, runId: report.reportId }).runId, report.reportId);
    assert.equal(DashboardErrorReportSchema.safeParse({ ...report, runId: "invalid" }).success, false);
    assert.equal(DashboardErrorReportSchema.safeParse({ ...report, unknown: "value" }).success, false);
  });
});
