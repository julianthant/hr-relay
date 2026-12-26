import { unusedWorkerPool } from "./unused-worker-pool.js";
import { PREFERENCES_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { releaseSeededWriteOwners } from "../timeline-write-fixture.js";
import { createProfileFixtureSet, boundProfileCredentials } from "../admission-fixture.js";
import { default as assert } from "node:assert/strict";
import { join } from "node:path";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { composeRuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import { createRuntimePreflightRunners, type RuntimePreflightRunnerInput } from "../../../../src/backend/app/preflight/runtime-runners.js";
import { createCommandKernel, type CommandKernelDependencies } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { createCredentialStore } from "../synthetic-storage-admission.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { initialProtectedStoreRecord, PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedStoreRecordSchema } from "../../../../src/models/config/protected-settings.js";
import { type PreflightRunner, type PreflightRunnerContext } from "../../../../src/models/preflight/preflight.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../fixtures/intake-kernel-seams.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../fixtures/preflight-seams.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";

type RunnerConfiguration = (runners: readonly PreflightRunner[], input: RuntimePreflightRunnerInput) => readonly PreflightRunner[];
type ProfileFixtures = ReturnType<typeof createProfileFixtureSet>;

export function createRuntimeAdmissionFixture() {
  const profiles = createProfileFixtureSet();
  const cleanup: (() => Promise<void>)[] = [];
  return {
    harness: (configureRunners?: RunnerConfiguration, duo?: RuntimePreflightRunnerInput["duo"]) =>
      createHarness({ profiles, cleanup, configureRunners, duo }),
    dispose: async () => {
      for (const dispose of cleanup.splice(0).reverse()) await dispose();
    },
    close: () => profiles.close(),
  };
}

export function assertBlockedRefusal(result: unknown, runId: string): void {
  assert.ok(typeof result === "object" && result !== null && "summary" in result && typeof result.summary === "string", JSON.stringify(result));
  const { summary, ...refusal } = result;
  assert.deepEqual(refusal, { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", runId, reason: "blocked" });
  assert.match(summary, /^[a-z0-9-]+(?:\.[a-z0-9-]+)+: \S/u);
}

const descriptors = { resolve: (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined };

function controlPreflight({ profile, clock, database, configureRunners, duo }: {
  profile: Awaited<ReturnType<ProfileFixtures["create"]>>;
  clock: ReturnType<typeof manualClock>;
  database: AuthorityDatabase;
  configureRunners?: RunnerConfiguration | undefined;
  duo?: RuntimePreflightRunnerInput["duo"];
}) {
  const repoRoot = profile.workspace;
  let protectedRecord = initialProtectedStoreRecord(), protectedFault: Error | undefined;
  let protectedRead = () => protectedRecord;
  const faults = new Set<string>(); const probes: string[] = []; let supportMissing = false;
  const readProtected = () => {
    if (protectedFault !== undefined) throw protectedFault;
    return protectedRead();
  };
  const freshPreflight = () => composeRuntimePreflight({ admission: profile.admission, credentials: boundProfileCredentials(profile.admission),
    database, clock, repoRoot, isolation: rebuildRuntimeIsolation, descriptors,
    descriptorSetHash: personLookupDescriptor.contractFingerprint, protectedSecrets: { read: readProtected }, environment: {}, duo,
    runnerFactory: input => {
      const available = healthyRuntimePreflightRunners(input);
      const missing = supportMissing ? createRuntimePreflightRunners(input).find(runner => runner.check === "browser.duo-key") : undefined;
      const controlled = available.map(runner => missing !== undefined && runner.check === missing.check ? missing : ({ ...runner, async run(context: PreflightRunnerContext) {
        probes.push(runner.check);
        return faults.has(runner.check) ? { check: runner.check, state: "unhealthy" as const, summary: "Controlled dependency unavailable", impact: "Selected work cannot use it" } : runner.run(context);
      } }));
      return configureRunners?.(controlled, input) ?? controlled;
    } });
  const preflight = freshPreflight();
  return {
    preflight, freshPreflight, faults, probes,
    changeProtected() {
      protectedRecord = ProtectedStoreRecordSchema.parse({ ...protectedRecord, revision: 2,
        lastApplied: { commandId: "77777777-7777-4777-8777-777777777777", commandFingerprint: "7".repeat(64), expectedRevision: 1, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: "88888888-8888-4888-8888-888888888888" } });
    },
    missing() { supportMissing = true; },
    failProtectedReads(fault: Error | undefined) { protectedFault = fault; },
    readProtectedWith(read: typeof protectedRead) { protectedRead = read; },
  };
}

function initializeRuntime(profile: Awaited<ReturnType<ProfileFixtures["create"]>>, database: AuthorityDatabase, clock: ReturnType<typeof manualClock>) {
  const { stateRoot } = profile;
  const resolved = resolveConfigWithProvenance({}, hostConfigFacts({}), clock,
    { stateRoot, artifactRoot: profile.admission.artifactRoot });
  const identity = { configSnapshotId: "66666666-6666-4666-8666-666666666666", configFingerprint: resolved.fingerprint };
  database.authority.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: identity.configSnapshotId, fingerprint: resolved.fingerprint,
    config: resolved.config, provenance: resolved.provenance, revision: 1, capturedAt: clock.now().toISOString(), capturedBy: "local-operator" });
  return identity;
}

interface HarnessOptions {
  profiles: ProfileFixtures;
  cleanup: (() => Promise<void>)[];
  configureRunners?: RunnerConfiguration | undefined;
  duo?: RuntimePreflightRunnerInput["duo"];
}

async function createHarness({ profiles, cleanup, configureRunners, duo }: HarnessOptions) {
  const profile = await profiles.create();
  const repoRoot = profile.workspace, stateRoot = profile.stateRoot;
  const clock = manualClock(new Date("2026-09-19T12:00:00Z"));
  const database = AuthorityDatabase.open({ path: join(stateRoot, "state.db"), busyTimeoutMs: 250, migrationOwner: "preflight-test" }, { clock });
  cleanup.push(async () => {
    releaseSeededWriteOwners(database, clock.now().toISOString());
    database.close();
    await profile.close();
  });
  const identity = initializeRuntime(profile, database, clock);
  const controls = controlPreflight({ profile, clock, database, configureRunners, duo });
  const { preflight } = controls;
  let publications = 0;
  const lifecycle = new RunRecordService({ database, clock, ids: sequentialIdFactory("b"), publishQueued: () => { publications += 1; },
    admitQueuedRun: run => preflight.admission.assertReady(preflight.runScope(run.envelope)) });
  const plans = createStartPlanService({ authority: database, authorityRead: database, descriptors, clock, ids: sequentialIdFactory("a"),
    planTtlMs: 600_000, ...identity, plannedBy: "local-operator", preflight: preflight.admission });
  const unexpected = (): never => { throw new Error("Unexpected unrelated effect"); };
  let authorityDepth = 0;
  const kernelDependencies: CommandKernelDependencies = { lifecycle, authority: { withAuthorityTransaction: work => database.withAuthorityTransaction(repositories => {
    authorityDepth++;
    try { return work(repositories); } finally { authorityDepth--; }
  }) }, clock, ids: sequentialIdFactory("c"), appVersion: "0.1.0", descriptors,
    preflight: preflight.admission, configIdentity: identity, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    settings: createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, hostConfigFacts({}), clock,
      { stateRoot, artifactRoot: profile.admission.artifactRoot }), createCredentialStore({ stateRoot })),
    writeResolution: { recheck: unexpected, resolveAbsent: unexpected },
    workerRuntime: { pool: unusedWorkerPool(unexpected) } };
  const kernel = createCommandKernel(kernelDependencies);
  let capacityCalls = 0, projections = 0;
  const serviceWithKernel = (kernel: ReturnType<typeof createCommandKernel>) => createDashboardCommandService({ kernel, projection: { ingestAuthority: () => { projections++; }, refreshRun: unexpected },
    startWorkerCapacity: { workflowOf: () => personLookupDescriptor.id, ensure: async () => { capacityCalls++; },
      queuedWorkflows: unexpected, ensureContinuation: unexpected, detach: work => { void work; }, startupPending: () => false } });
  const service = serviceWithKernel(kernel);
  const ingress = { workflowId: personLookupDescriptor.id, submissions: [{ emplId: "10873698" }], dryRun: false };
  const command = (plan: ReturnType<typeof plans.plan>) => ({ commandId: "99999999-9999-4999-8999-999999999999", requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "start", type: "start-run",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  return {
    ...controls, profile, service, serviceWithKernel, admission: profile.admission, clock, database, stateRoot, repoRoot, identity, plans, kernel, lifecycle, ingress, command,
    get authorityDepth() { return authorityDepth; },
    get capacityCalls() { return capacityCalls; },
    get projections() { return projections; },
    get publications() { return publications; },
    kernelWithDependencies: (overrides: Partial<CommandKernelDependencies>) => createCommandKernel({ ...kernelDependencies, ...overrides }),
    kernelWith: (workerRuntime: CommandKernelDependencies["workerRuntime"]) => createCommandKernel({ ...kernelDependencies, workerRuntime }),
  };
}
