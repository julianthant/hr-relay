import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { buildPreflightReport, PreflightReportSchema, requiredPreflightChecks } from "../../../src/models/preflight/preflight.js";
import { auditRuntimeDependencyCoverage, PREFLIGHT_CHECKS, RUNTIME_DEPENDENCIES, RUNTIME_DEPENDENCY_REGISTRY, RuntimeCapabilitySchema, type RuntimeCapability } from "../../../src/models/runtime/runtime-dependencies.js";
import { manualClock } from "../../../src/rules/time/clock.js";

const CLOCK = manualClock(new Date("2026-08-10T12:00:00-07:00"));
const CONFIG_FINGERPRINT = "a".repeat(64);

function reportFor(
  capabilities: readonly RuntimeCapability[],
  unhealthyChecks: ReadonlySet<string> = new Set(),
) {
  return buildPreflightReport({
    configFingerprint: CONFIG_FINGERPRINT,
    requestedCapabilities: capabilities,
    observations: requiredPreflightChecks(capabilities).map((check) => unhealthyChecks.has(check)
      ? { check, state: "unhealthy" as const, summary: `${check} unavailable`, impact: `${check} cannot be used` }
      : { check, state: "healthy" as const, summary: `${check} healthy` }),
    clock: CLOCK,
  });
}

function resultFor(report: ReturnType<typeof reportFor>, check: string) {
  const result = report.results.find((candidate) => candidate.check === check);
  assert.ok(result, `missing result for ${check}`);
  return result;
}

describe("runtime dependency registry", () => {
  it("covers every runtime capability with dependency-backed preflight metadata", () => {
    assert.deepEqual(auditRuntimeDependencyCoverage(RUNTIME_DEPENDENCY_REGISTRY), []);
    for (const capability of RuntimeCapabilitySchema.options) {
      assert.equal(requiredPreflightChecks([capability]).length > 0, true, capability);
    }
    assert.equal(PREFLIGHT_CHECKS.every(({ severity }) => severity === "warning" || severity === "error"), true);
    assert.deepEqual(new Set(PREFLIGHT_CHECKS.map(({ runner }) => runner)), new Set(["pure", "io"]));
    assert.equal(RUNTIME_DEPENDENCIES.every(({ consumer, scenario, justification }) => (
      consumer.length > 0 && scenario.startsWith("preflight/") && justification.length > 0
    )), true);
  });
});

describe("preflight selection and reports", () => {
  it("rejects duplicate requested capabilities and unknown, duplicate, missing, or unrequested observations", () => {
    assert.throws(() => requiredPreflightChecks(["dashboard.serve", "dashboard.serve"]), /requested capabilities contain duplicates/);
    assert.throws(() => buildPreflightReport({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      observations: [{ check: "unknown.check", state: "healthy", summary: "unknown" }],
      clock: CLOCK,
    }), /unknown checks: unknown.check/);
    assert.throws(() => buildPreflightReport({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      observations: [
        { check: "provider.census", state: "healthy", summary: "first" },
        { check: "provider.census", state: "healthy", summary: "second" },
      ],
      clock: CLOCK,
    }), /duplicate check ids: provider.census/);
    assert.throws(() => buildPreflightReport({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      observations: [],
      clock: CLOCK,
    }), /omit selected checks: provider.census/);
    assert.throws(() => buildPreflightReport({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      observations: [{ check: "filesystem.health", state: "healthy", summary: "filesystem healthy" }],
      clock: CLOCK,
    }), /unrequested checks: filesystem.health/);
  });

  it.each([
    ["missing browser", ["executor.run"], "browser.assets", "executor.run"],
    ["stale fiscal year", ["workflow.kuali-fill"], "fiscal.current", "workflow.kuali-fill"],
    ["bad route URL", ["system.ucpath.prod"], "endpoint.ucpath.prod", "system.ucpath.prod"],
    ["low disk", ["dashboard.serve"], "filesystem.health", "dashboard.serve"],
    ["corrupt DB", ["dashboard.serve"], "authority.health", "dashboard.serve"],
    ["missing workflow secret", ["workflow.sharepoint-download"], "secrets.sharepoint-roster", "workflow.sharepoint-download"],
  ] as const)("blocks the exact selected capability for %s", (_label, capabilities, check, blocked) => {
    const report = reportFor(capabilities, new Set([check]));
    const result = resultFor(report, check);
    assert.equal(result.status, "fail");
    if (result.status === "fail") assert.deepEqual(result.blocks, [blocked]);
  });

  it("produces a healthy report with unique selected results and no impact fields", () => {
    const report = reportFor(["dashboard.serve"]);
    assert.equal(report.results.every(({ status }) => status === "pass"), true);
    assert.equal(new Set(report.results.map(({ check }) => check)).size, report.results.length);
    assert.equal(JSON.stringify(report).includes("impact"), false);
    assert.equal(PreflightReportSchema.safeParse(report).success, true);
  });

  it("semantically rejects duplicate/unregistered results, invalid blocks, and healthy impact", () => {
    const report = reportFor(["dashboard.serve"]);
    const first = report.results[0];
    assert.notEqual(first, undefined);
    if (first === undefined) return;

    assert.equal(PreflightReportSchema.safeParse({
      ...report,
      requestedCapabilities: [...report.requestedCapabilities, "dashboard.serve"],
    }).success, false);
    assert.equal(PreflightReportSchema.safeParse({
      ...report,
      results: [...report.results, first],
    }).success, false);
    assert.equal(PreflightReportSchema.safeParse({
      ...report,
      results: report.results.map((result, index) => index === 0 ? { ...result, check: "unknown.check" } : result),
    }).success, false);
    assert.equal(PreflightReportSchema.safeParse({
      ...report,
      results: report.results.map((result, index) => index === 0
        ? { status: "fail", check: result.check, summary: "bad", blocks: ["provider.census"], remediation: "repair" }
        : result),
    }).success, false);
    assert.equal(PreflightReportSchema.safeParse({
      ...report,
      results: report.results.map((result, index) => index === 0 ? { ...result, impact: "healthy cannot have impact" } : result),
    }).success, false);
  });
});
