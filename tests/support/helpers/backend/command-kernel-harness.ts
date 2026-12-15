import { createBoundProfileFixture, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import { WorkerPoolError } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { testRunContinuation } from "../../fixtures/run-lifecycle-fixtures.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { createCommandKernel, type CommandKernel, type CommandKernelDependencies } from "../../../../src/backend/runs/commands/command-kernel.js";
import type { SettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-command.js";
import type { WorkerPoolRuntimeAdoption } from "../../../../src/backend/runs/commands/worker-pool-commands.js";
import type { WriteResolutionExecutor } from "../../../../src/backend/runs/commands/write-resolution-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../fixtures/intake-kernel-seams.js";
import { seedInitialSettingsRuntimeConfig } from "../../fixtures/operator-command-fixtures.js";
import { NOW } from "../../fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { AuthorityDatabase, createCredentialStore } from "../synthetic-storage-admission.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";

import { kernelDescriptors, createPlan, commandFixture } from "./command-kernel-plans.js";
interface FakeWorkerMember { readonly lifetimeId: string; readonly version: number; readonly state: "running" | "stopping" | "exited" }

type RepositoryWrap = (repositories: AuthorityRepositories) => AuthorityRepositories;

type AuthorityTransactionWrap = <Result>(
  database: AuthorityDatabase,
  work: (repositories: AuthorityRepositories) => Result,
) => Result;

interface HarnessOptions extends Pick<CommandKernelDependencies, "assistantRevalidate" | "preflight"> {
  readonly workerStopExit?: "observed" | "unobserved";
  readonly publishQueued?: ConstructorParameters<typeof RunRecordService>[0]["publishQueued"];
  readonly profile?: BoundProfileStorageFixture;
  readonly prepareAssistantModelPreference?: import("../../../../src/backend/runs/commands/command-kernel.js").CommandKernelDependencies["prepareAssistantModelPreference"];
  readonly failureResolution?: import("../../../../src/backend/runs/commands/command-kernel.js").CommandKernelDependencies["failureResolution"];
  readonly commandNotices?: CommandKernelDependencies["commandNotices"];
  readonly afterAuthorityCommit?: () => void;
  readonly descriptors?: readonly AnyWorkflowDescriptor[];
}

export interface Harness {
  readonly database: AuthorityDatabase;
  readonly kernel: CommandKernel;
  readonly clock: ReturnType<typeof manualClock>;
  readonly plannerIds: ReturnType<typeof sequentialIdFactory>;
  readonly workerCalls: string[];
  readonly workerMembers: Map<string, FakeWorkerMember>;
  readonly writeCalls: string[];
  readonly credentials: ReturnType<typeof createCredentialStore>;
  readonly stateRoot: string;
}

function acceptingWorkerRuntime(calls: string[], members: Map<string, FakeWorkerMember>, stopExit: HarnessOptions["workerStopExit"]): WorkerPoolRuntimeAdoption {
  let lifetimes = 0;
  const state = (workerId: string) => members.get(workerId)?.state ?? "absent";
  return { pool: {
    admit: async () => undefined,
    assertMember: target => {
      const member = members.get(target.workerId);
      if ((member?.lifetimeId ?? null) !== target.lifetimeId || (member?.version ?? 0) !== target.expectedVersion) {
        throw Object.assign(new Error("WORKER_TARGET_STALE"), { code: "WORKER_TARGET_STALE" });
      }
      return state(target.workerId);
    },
    start: async member => { calls.push(`start:${member.workerId}`);
      if (state(member.workerId) === "running") throw Object.assign(new Error("WORKER_ALREADY_RUNNING"), { code: "WORKER_ALREADY_RUNNING" });
      members.set(member.workerId, { lifetimeId: `00000000-0000-4000-8000-${String(++lifetimes).padStart(12, "0")}`, version: 0, state: "running" }); },
    ensure: async member => { calls.push(`ensure:${member.workerId}`);
      if (state(member.workerId) === "absent" || state(member.workerId) === "exited") members.set(member.workerId,
        { lifetimeId: `00000000-0000-4000-8000-${String(++lifetimes).padStart(12, "0")}`, version: 0, state: "running" }); },
    stop: async (workerId, reason) => {
      calls.push(`stop:${workerId}:${reason}`);
      const member = members.get(workerId);
      if (member === undefined) return;
      members.set(workerId, { ...member, version: member.version + 1, state: stopExit === "unobserved" ? "stopping" : "exited" });
      if (stopExit === "unobserved") throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED");
    },
    remove: async member => { calls.push(`remove:${member.workerId}`); members.delete(member.workerId); },
    direct: async (workerId, directive) => { calls.push(`direct:${workerId}:${directive}`); },
    browser: async (target, type) => { calls.push(`${type}:${target.browserSessionId}`); },
    checkParkedWrite: async target => { calls.push(`check-parked-write:${target.workerId}`); throw new Error("fixture pool has no parked-write probe"); },
  } };
}

function requeueingWriteResolution(calls: string[], database: AuthorityDatabase, clock: ReturnType<typeof manualClock>): WriteResolutionExecutor {
  const executor = createWriteResolutionExecutor({
    continuation: testRunContinuation(database, clock), ids: sequentialIdFactory("c"),
    descriptors: { resolve: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined }  });
  return {
    recheck: (repositories, context) => { calls.push(`${context.command.type}:${context.run.envelope.runId}`); return executor.recheck(repositories, context); },
    resolveAbsent: (repositories, context) => { calls.push(`${context.command.type}:${context.run.envelope.runId}`); return executor.resolveAbsent(repositories, context); },
  };
}

function kernelOverrides(options: HarnessOptions) {
  return {
    ...(options.profile === undefined ? {} : { authorityProfileId: options.profile.admission.profileBinding.profileId }),
    ...(options.prepareAssistantModelPreference === undefined ? {} : { prepareAssistantModelPreference: options.prepareAssistantModelPreference }),
    ...(options.failureResolution === undefined ? {} : { failureResolution: options.failureResolution }),
    ...(options.commandNotices === undefined ? {} : { commandNotices: options.commandNotices }),
    ...(options.assistantRevalidate === undefined ? {} : { assistantRevalidate: options.assistantRevalidate }),
    ...(options.preflight === undefined ? {} : { preflight: options.preflight }),
  };
}

function harnessKernel(context: { database: AuthorityDatabase; stateRoot: string; clock: Harness["clock"];
  descriptors: readonly AnyWorkflowDescriptor[] }, options: HarnessOptions, settingsOverride?: SettingsApplicationExecutor, transactionWrap?: AuthorityTransactionWrap): Harness {
  const { database, stateRoot, clock, descriptors } = context;
  const workerCalls: string[] = [];
  const workerMembers = new Map<string, FakeWorkerMember>();
  const writeCalls: string[] = [];
  const credentials = createCredentialStore({ stateRoot });
  const kernel = createCommandKernel({
    ...kernelOverrides(options),
    lifecycle: new RunRecordService({ database: database, clock: clock, ids: sequentialIdFactory("e"), publishQueued: options.publishQueued ?? (() => {}) }),
    appVersion: "0.1.0",
    configIdentity: { configFingerprint: database.authority.runtimeConfig.get()!.configFingerprint, configSnapshotId: database.authority.runtimeConfig.get()!.configSnapshotId },
    intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS,
    authority: {
      withAuthorityTransaction: (work) => {
        const wrappedWork = (repositories: AuthorityRepositories) =>
          work(repositories);
        const result = transactionWrap === undefined
          ? database.withAuthorityTransaction(wrappedWork)
          : transactionWrap(database, wrappedWork);
        options.afterAuthorityCommit?.();
        return result;
      },
    },
    clock,
    ids: sequentialIdFactory("d"),
    descriptors: {
      resolve: (workflowId) => descriptors.find((descriptor) => String(descriptor.id) === workflowId),
    },
    writeResolution: requeueingWriteResolution(writeCalls, database, clock),
    workbookRows: createRunWorkbookService({ database, clock }),
    workerRuntime: acceptingWorkerRuntime(workerCalls, workerMembers, options.workerStopExit),
    settings: settingsOverride ?? createSettingsApplicationExecutor((value) => resolveConfigWithProvenance(value, { primaryDisplay: null }, clock), credentials),
  });
  return { database, kernel, clock, plannerIds: sequentialIdFactory("f"), workerCalls, workerMembers, writeCalls, credentials, stateRoot };
}

function harnessFactory(profileFixture: () => Promise<BoundProfileStorageFixture>, profiles: BoundProfileStorageFixture[],
  openDatabases: AuthorityDatabase[], DESCRIPTOR_SET: readonly AnyWorkflowDescriptor[]) {
  return async function createHarness(
    wrap?: RepositoryWrap,
    settingsInputOrOptions?: SettingsApplicationExecutor | HarnessOptions,
    transactionWrap?: AuthorityTransactionWrap,
  ): Promise<Harness> {
    const options = settingsInputOrOptions !== undefined && !("applyOrdinary" in settingsInputOrOptions)
      ? settingsInputOrOptions : {};
    const descriptors = options.descriptors ?? DESCRIPTOR_SET;
    const settingsOverride = settingsInputOrOptions !== undefined && "applyOrdinary" in settingsInputOrOptions
      ? settingsInputOrOptions : undefined;
    const clock = manualClock(new Date(NOW));
    const created = options.profile === undefined ? await profileFixture() : undefined;
    const profile = options.profile ?? created;
    if (profile === undefined) throw new Error("kernel fixture profile missing");
    const path = profile.path;
    const stateRoot = profile.stateRoot;
    const database = AuthorityDatabase.open(
      { path, busyTimeoutMs: 250, migrationOwner: "kernel-test" },
      { clock },
    );
    if (created !== undefined) {
      profiles.push(created);
    }
    openDatabases.push(database);
    if (options.profile === undefined) seedInitialSettingsRuntimeConfig(database, clock);
    if (wrap !== undefined) {
      const transaction = database.withAuthorityTransaction.bind(database);
      database.withAuthorityTransaction = (work) => transaction((repositories) => work(wrap(repositories)));
    }

    return harnessKernel({ database, stateRoot, clock, descriptors }, options, settingsOverride, transactionWrap);
  };
}

function commandSequenceForWorld() {
  let commandSequence = 0;

  function nextCommandId(): string {
    commandSequence += 1;
    const tail = String(commandSequence).padStart(4, "0");
    return `cccccccc-${tail}-4000-8000-${tail}00000000`;
  }

  function startCommand(plan: ReturnType<typeof createPlan>, commandId = nextCommandId()) {
    return {
      commandId,
      requestedAt: NOW,
      requestedBy: "local-operator",
      source: "dashboard",
      family: "start",
      type: "start-run",
      target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.version },
      payload: {
        descriptorFingerprint: plan.descriptorFingerprint,
        configFingerprint: plan.configFingerprint,
        ingressSchemaHash: plan.ingressSchemaHash,
        canonicalInputSchemaHash: plan.canonicalInputSchemaHash,
        inputFingerprint: plan.inputFingerprint,
      },
    };
  }

  return { nextCommandId, startCommand };
}

function runCommands(nextCommandId: () => string) {
  function runCommand(type: string, runId: string, expectedVersion: number, extra?: Record<string, unknown>) {
    return {
      commandId: nextCommandId(),
      requestedAt: NOW,
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type,
      target: { runId, expectedVersion },
      ...(extra === undefined ? {} : extra),
    };
  }

  function applyCurrentSettings(harness: Harness): void {
    const patch = { "browser.headless": { set: false } } as const;
    harness.kernel.execute({
      commandId: nextCommandId(),
      requestedAt: NOW,
      requestedBy: "local-operator",
      source: "dashboard",
      family: "settings",
      type: "apply-settings",
      target: { expectedRevision: 1 },
      payload: {
        settingsSchemaHash: SETTINGS_SCHEMA_HASH,
        patchFingerprint: deriveSettingsPatchFingerprint(patch),
        patch,
      },
    });
  }

  return { runCommand, applyCurrentSettings };
}

export function createCommandKernelTestWorld(profileFixture: () => Promise<BoundProfileStorageFixture> = createBoundProfileFixture) {
  const roots: string[] = [];

  const openDatabases: AuthorityDatabase[] = [];
  const profiles: BoundProfileStorageFixture[] = [];

  function databasePath(name: string): string {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "hrauto-command-kernel-"));
    roots.push(root);
    return join(root, name);
  }

  const descriptors = kernelDescriptors();
  const commands = commandSequenceForWorld();
  const createHarness = harnessFactory(profileFixture, profiles, openDatabases, descriptors.DESCRIPTOR_SET);
  return { roots, openDatabases, profiles, databasePath, createHarness, ...commands, ...descriptors, createPlan, commandFixture,
    ...runCommands(commands.nextCommandId), _createPlan: createPlan };
}
