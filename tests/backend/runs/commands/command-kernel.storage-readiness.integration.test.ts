import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { it, vi } from "vitest";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { workflowPreflightScope } from "../../../../src/backend/runs/start/preflight-scope.js";
import { createPreflightReportService } from "../../../../src/backend/runtime/preflight/report-service.js";
import { createTimeoutDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { createPreflightAdmission } from "../../../../src/rules/preflight/preflight-admission.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { createPreflightHarness } from "../../../support/fixtures/preflight-seams.js";
import { findProfileFixtureAdmission } from "../../../support/helpers/admission-fixture.js";
import { settingsFixture } from "../../../support/helpers/backend/settings-activation-fixture.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const STALL_LIMIT_MS = 1_000;
const RETAINED_RUNS = 520;

async function withHeartbeat<T>(work: () => Promise<T>) {
  let tick = performance.now();
  let maxGap = 0;
  const sample = () => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - tick);
    tick = now;
  };
  const timer = setInterval(sample, 10);
  try {
    const result = await work();
    sample();
    return { result, maxGap };
  } finally {
    clearInterval(timer);
  }
}

function readiness(fixture: Awaited<ReturnType<typeof settingsFixture>>) {
  const { root, path, database, credentials, clock, snapshot } = fixture;
  const admission = findProfileFixtureAdmission(root);
  assert.ok(admission);
  const currentScope = () => workflowPreflightScope(personLookupDescriptor, {
    configSnapshotId: snapshot.configSnapshotId, configFingerprint: snapshot.fingerprint,
  });
  const options = { stateRootTrustAnchor: root, stateRoot: root, authorityPath: path,
    backupDirectory: join(root, "backups", "authority"), busyTimeoutMs: 500 };
  const preflight = createPreflightAdmission({
    clock, scheduler: createTimeoutDeadlineScheduler(clock), validate() {},
    runners: scope => requiredPreflightChecks(scope.requestedCapabilities).map(check => {
      if (check === "authority.health") return new AuthorityHealthPreflightRunner(admission, options, clock, credentials, database);
      const spec = PREFLIGHT_CHECKS.find(candidate => candidate.id === check);
      assert.ok(spec);
      return { check, kind: spec.runner, async run() { return { check, state: "healthy" as const, summary: "Controlled test observation" }; } };
    }),
  });
  return {
    preflight,
    reports: createPreflightReportService({ clock, runtime: { currentScope, admission: preflight },
      dashboard: createPreflightHarness(clock, snapshot.fingerprint).authority }),
  };
}

it("keeps the event loop responsive through Rerun readiness, stored plan and first Start", async () => {
  const f = await settingsFixture();
  const inspect = AuthorityDatabase.inspectExistingReadOnly.bind(AuthorityDatabase);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  // Make an accidental main-thread full-store scan exceed the budget even on a fast runner.
  const mainScan = vi.spyOn(AuthorityDatabase, "inspectExistingReadOnly").mockImplementation((...args) => {
    Atomics.wait(wait, 0, 0, STALL_LIMIT_MS + 100);
    return inspect(...args);
  });
  try {
    f.database.withAuthorityTransaction(() => {
      for (let index = 0; index < RETAINED_RUNS; index++) f.create({ matchKey: `retained-${String(index)}` });
    });
    const { preflight, reports } = readiness(f);
    const workflowId = personLookupDescriptor.id;
    const descriptors = { resolve: (id: string) => id === workflowId ? personLookupDescriptor : undefined };
    const ids = { uuid: randomUUID };
    const planner = createStartPlanService({ authority: f.database, authorityRead: f.database, clock: f.clock,
      ids, descriptors, preflight, planTtlMs: 60_000, configFingerprint: f.snapshot.fingerprint,
      configSnapshotId: f.snapshot.configSnapshotId, plannedBy: "local-operator" });
    const kernel = createCommandKernel({ lifecycle: f.service, appVersion: "0.1.0", configIdentity: UNSTORED_CONFIG_IDENTITY,
      intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS, authority: f.database,
      clock: f.clock, ids, descriptors, preflight, workerRuntime: { pool: unusedWorkerPool() },
      writeResolution: { recheck: () => assert.fail("unexpected write"), resolveAbsent: () => assert.fail("unexpected write") },
    });
    const operator = { requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator" };
    const signal = new AbortController().signal;
    const dialog = await withHeartbeat(() => reports.execute({ ...operator, commandId: randomUUID(), source: "settings-surface",
      type: "rerun-preflight", target: { selection: { workflowId }, expectedConfigFingerprint: f.snapshot.fingerprint,
        expectedDescriptorFingerprint: personLookupDescriptor.contractFingerprint } }, signal));
    assert.match(dialog.result.report.results.find(result => result.check === "authority.health")?.summary ?? "",
      /520 span run\(s\) are reconciled/u);

    const prepareAndPlan = planner.prepareAndPlan?.bind(planner);
    assert.ok(prepareAndPlan);
    const plan = await withHeartbeat(() => prepareAndPlan({ workflowId, submissions: [{ emplId: "10800000" }],
      dryRun: false, browserMode: "headless", captureBrowserScreenshots: false }, signal));
    assert.equal(plan.result.planned.length, 1, JSON.stringify(plan.result.refused));
    const { startPlanId, expectedVersion, fingerprints } = plan.result;
    const start = await withHeartbeat(() => kernel.executeStart({ ...operator, commandId: randomUUID(), source: "dashboard",
      family: "start", type: "start-run", target: { workflowId, startPlanId, expectedVersion }, payload: fingerprints }));
    assert.equal(start.result.state, "applied", JSON.stringify(start.result));

    const gaps = { dialog: dialog.maxGap, plan: plan.maxGap, start: start.maxGap };
    assert.ok(Math.max(...Object.values(gaps)) < STALL_LIMIT_MS, `Readiness blocked the event loop: ${JSON.stringify(gaps)} ms`);
    assert.equal(mainScan.mock.calls.length, 0, "readiness entered the full-store inspector on the event loop");
  } finally {
    mainScan.mockRestore();
    await f.close();
  }
}, 30_000);
