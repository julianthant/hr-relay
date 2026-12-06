import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, it, vi } from "vitest";
import { composeDashboardRuntime } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createCommandKernel, type CommandKernelDependencies } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";

const composed = vi.hoisted((): CommandKernelDependencies[] => []);
vi.mock("../../../../src/backend/runs/commands/command-kernel.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/runs/commands/command-kernel.js")>();
  return { ...actual, createCommandKernel: (dependencies: CommandKernelDependencies) => {
    composed.push(dependencies); return actual.createCommandKernel(dependencies);
  } };
});
const world = createEmergencyContactRetryWorld();
afterEach(world.cleanup);
afterAll(world.releaseTemplates);

async function dashboardDescriptors() {
  const profile = await createBoundProfileFixture(), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(profile.workspace, name));
  const runtime = composeProfileRuntime({ admission: profile.machine, clock, hostFacts: { primaryDisplay: null } });
  const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: clock.now().toISOString() });
  assert.ok(active.state === "active");
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  try {
    const before = composed.length;
    dashboard = await composeDashboardRuntime({ lifetimeLock: profile.lifetime, admission: profile.machine,
      profile: { runtime, token: active.token }, repoRoot: profile.workspace, clock, isolation: rebuildRuntimeIsolation,
      env: {}, backendPortOverride: 0, frontendPortOverride: 0, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { spawn: () => { throw new Error("composition proof must not launch a worker"); } } });
    const created = composed.slice(before); assert.equal(created.length, 1);
    const { descriptors, readableDescriptors } = created[0];
    assert.ok(readableDescriptors);
    return { descriptors, readableDescriptors };
  } finally {
    try { if (dashboard === undefined) await runtime.logout.close(); else await dashboard.stop(); }
    finally { await profile.close(); }
  }
}

it("admits Retry of a failed Emergency Contact member through the dashboard's descriptor wiring", async () => {
  const production = await dashboardDescriptors();
  assert.equal(production.descriptors.resolve("emergency-contact-member"), undefined);
  assert.equal(production.readableDescriptors.resolve("emergency-contact-member")?.id, "emergency-contact-member");

  const f = await world.fixture();
  await f.canonical.execute(f.parentRun, new AbortController().signal);
  const failed = f.children().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.ok(failed);
  const unused = (): never => { throw new Error("unrequested native fixture effect"); };
  const kernel = createCommandKernel({ authority: f.database, lifecycle: f.canonical.lifecycle, clock: f.clock,
    ids: { uuid: randomUUID }, appVersion: "0.1.0", ...production,
    ensureReceipt: runId => createReceiptService({ database: f.database, runReader: f.canonical.lifecycle,
      descriptors: [f.root.descriptor] }).ensureReceipt(runId),
    configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    writeResolution: { recheck: unused, resolveAbsent: unused }, workerRuntime: { pool: unusedWorkerPool(unused) } });

  const retry = f.runCommand("retry", failed);
  const retried = kernel.execute(retry);
  assert.equal(retried.state, "applied", JSON.stringify(retried));
  const replacement = f.children().find(child => child.envelope.retryOf === failed.envelope.runId);
  assert.equal(replacement?.envelope.workflow, "emergency-contact-member");
  assert.equal(kernel.execute(retry).state, "already-applied");
});
