import type { hostConfigFacts } from "../../../../models/config/host-display.js";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, AssistantModelPreferenceViewSchema } from '../../../../models/dashboard/assistant.js';
import { ActorIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { runQueuedSpanEvent } from "../../../runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import { reconcileStartupCrash } from "../../../runs/lifecycle/startup-crash-recovery.js";
import { activeSettingsRuntimeIdentity, readBootSettings, startSettingsKeepAwake } from "../../../runtime/settings/settings-runtime.js";
import { observeCredentialPresence } from "../../../storage/configuration/credential-store.js";
import { createDuoCredentialStore } from "../../../storage/configuration/duo-credential-store.js";
import { createTimelineEmitter } from "../../../storage/events/timeline-emitter.js";
import { AuthoritySourceClosureUnprovedError } from "../../../storage/source-closure.js";
import { DASHBOARD_LAUNCH_NONCE_ENV } from "../../../transports/http/frontend-owner.js";
import { createDashboardPreflight } from "../../preflight/dashboard-runners.js";
import { composeRuntimePreflight } from "../../preflight/runtime-admission.js";
import { DESCRIPTORS, READABLE_WORKFLOW_MODULES, SERVER_REGISTRY, descriptorSetHash } from "../../registries/workflow-registry.js";
import { type DashboardComposeInput, type StartupCleanup, type StartupCustody } from "./runtime-contracts.js";
import { composeSettings } from "./settings.js";
import { type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { assertRetainedProfileBrowserRoot } from "../../../storage/maintenance/profile-custody.js";
import { prepareDashboardStartupQueue } from "./disposable-replay.js";
import type { DashboardRuntimeResources, prepareDashboardEnvironment } from "./runtime-resources.js";

type Environment = ReturnType<typeof prepareDashboardEnvironment>;
type Context = DashboardRuntimeResources["context"];

export function modelSelection({ profile, assertCurrent }: Environment, context: Context) {
  const { database, admission } = context;
  const selectedModelProfileId = admission.profileBinding.profileId, selectedModelEpoch = context.profileEpoch;
  const assertSelectedModelContext = (): true => {
    assertCurrent();
    if (profile.runtime.storage.selectedContext(profile.token) !== context || context.profileEpoch !== selectedModelEpoch
      || admission.profileBinding.profileId !== selectedModelProfileId) throw new Error('assistant-model-context-changed');
    context.assertCurrent();
    return true;
  };
  const captureSelectedModel = () => database.withAuthorityReadSnapshot(() => {
    assertSelectedModelContext();
    const record = database.authority.assistantModelPreference.get();
    const identity = record === undefined ? undefined : canonicalJsonStringify(record);
    const view = AssistantModelPreferenceViewSchema.parse({ profileId: selectedModelProfileId, epoch: selectedModelEpoch,
      ...(record === undefined
        ? { revision: 0, preference: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } }
        : { revision: record.revision, preference: record.preference }) });
    const assertPreferenceCurrent = (): true => {
      assertSelectedModelContext();
      const current = database.authority.assistantModelPreference.get();
      if ((current === undefined ? undefined : canonicalJsonStringify(current)) !== identity) throw new Error('assistant-model-preference-changed');
      return true;
    };
    assertSelectedModelContext();
    return { view, assertPreferenceCurrent };
  });
  return { selectedModelProfileId, selectedModelEpoch, assertSelectedModelContext, captureSelectedModel };
}

export function runtimeSettings(options: { input: DashboardComposeInput; startupCleanups: StartupCleanup[]; environment: Environment;
  context: Context; hostFacts: ReturnType<typeof hostConfigFacts>; readLanes: DashboardReadLanes }) {
  const { input, startupCleanups, environment, context, hostFacts, readLanes } = options;
  const { requiredClosure, env, clock, assertCurrent, runtimeStoragePair } = environment;
  const { database, admission } = context;
  const bootConfig = (() => {
    const persistedSettings = database.withAuthorityTransaction((repositories) => readBootSettings(repositories));
    return Object.freeze({
      persistedSettings,
      resolved: context.resolveSettings(persistedSettings.settings),
    });
  })();
  const { persistedSettings, resolved } = bootConfig;
  const protectedSettingsAuthority = context.credentials;
  const settingsProcesses = input.profileSettingsProcesses?.({
    admission, lifetime: input.lifetimeLock, profileEpoch: context.profileEpoch, hostFacts, assertCurrent,
  });
  if (settingsProcesses !== undefined) startupCleanups.push(requiredClosure(() => settingsProcesses.close()), requiredClosure(() => settingsProcesses.closeCommands()));
  const protectedSecrets = { read: () => { assertCurrent(); const result = context.protectedSecrets.read(); assertCurrent(); return result; } };
  const settingsBoundary = composeSettings({ database, readLanes, hostFacts, clock, active: activeSettingsRuntimeIdentity,
    environment: env, credentials: protectedSettingsAuthority,
    readProtectedPresence: () => observeCredentialPresence(protectedSettingsAuthority, admission),
    ...(settingsProcesses === undefined ? {} : { readProtectedSettings: () => settingsProcesses.read() }),
    runtimeStoragePair,
    resolveSettings: settings => { assertCurrent(); const result = context.resolveSettings(settings); assertCurrent(); return result; }, assertCurrent,
    withReadProof: read => admission.machine.withDashboardReadProof(read),
    assertBrowserRoot: path => { assertRetainedProfileBrowserRoot(context.admission, path); } });
  return { persistedSettings, resolved, protectedSettingsAuthority, settingsProcesses, protectedSecrets, settingsBoundary };
}

export function bindDashboardPreflight(input: DashboardComposeInput, environment: Environment, context: Context,
  resources: Pick<DashboardRuntimeResources, "resolved" | "backupDirectory" | "setHash">) {
  const { database, admission } = context;
  const { resolved, backupDirectory, setHash } = resources;
  const { repoRoot, stateRoot, artifactRoot, frontend, env, clock } = environment;
  const { runners: dashboardPreflightRunners, authority: preflightAuthority } = createDashboardPreflight({
    repoRoot,
    config: resolved.config,
    stateRoot,
    artifactRoot,
    backendPort: input.applicationTransport?.listener.port ?? input.backendPortOverride ?? input.isolation.backendPort,
    frontendPort: frontend === "built-bundle" ? 0 : input.frontendPortOverride ?? input.isolation.frontendPort,
    ...(env[DASHBOARD_LAUNCH_NONCE_ENV] === undefined
      ? {}
      : { frontendOwnerNonce: env[DASHBOARD_LAUNCH_NONCE_ENV] }),
    clock,
    admission,
    credentials: context.credentials,
    backupDirectory,
    authorityOwner: database.backup,
    configFingerprint: resolved.fingerprint,
    descriptorFingerprint: setHash,
  });
  if (input.applicationTransport !== undefined) dashboardPreflightRunners.markBackendOwned(input.applicationTransport.listener.port);
  return { dashboardPreflightRunners, preflightAuthority };
}
export function activateConfig({ clock, ids }: Environment, database: AuthorityDatabase, { persistedSettings, resolved }: ReturnType<typeof runtimeSettings>) {
  const now = clock.now().toISOString();
  const configSnapshotId = ids.uuid();
  database.withAuthorityTransaction((repositories) => {
    const snapshot = {
      configSnapshotId,
      revision: persistedSettings.revision,
      fingerprint: resolved.fingerprint,
      capturedAt: now,
      capturedBy: LOCAL_OPERATOR_ACTOR_ID,
      config: resolved.config,
      preferences: resolved.preferences, preferencesFingerprint: resolved.preferencesFingerprint,
      provenance: resolved.provenance,
    };
    if (repositories.runtimeConfig.get() === undefined) {
      repositories.runtimeConfig.initialize(snapshot);
      return;
    }
    repositories.configSnapshots.insert(snapshot);
    repositories.runtimeConfig.activate({
      settingsRevision: persistedSettings.revision,
      settingsFingerprint: persistedSettings.settingsFingerprint,
      configSnapshotId,
      configFingerprint: resolved.fingerprint,
      activatedAt: now,
    });
  });
  return configSnapshotId;
}

export function startLifecycle({ input, environment, custody, wakeForWork }: { input: DashboardComposeInput; environment: Environment; custody: StartupCustody; wakeForWork: (workflowId: string) => void }, context: Context,
  { loggingRepository, debugEvents }: Pick<DashboardRuntimeResources, "loggingRepository" | "debugEvents">, protectedSecrets: DashboardRuntimeResources["protectedSecrets"]) {
  const { machineAdmission, clock, ids, repoRoot, env, replayWorkspace, profile } = environment;
  const { database, admission } = context;
  const spanWriter = createTimelineEmitter({ repository: loggingRepository, clock });
  const descriptors = {
    resolve: (workflowId: string) => SERVER_REGISTRY[workflowId]?.descriptor,
  };
  const readableDescriptors = { resolve: (workflowId: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor };
  const setHash = descriptorSetHash(DESCRIPTORS.map((descriptor) => descriptor.contractFingerprint));
  const runtimePreflight = composeRuntimePreflight({ duo: createDuoCredentialStore(admission, clock), admission, credentials: context.credentials, database, clock, repoRoot, isolation: input.isolation,
    descriptors, runDescriptors: readableDescriptors, descriptorSetHash: setHash, protectedSecrets, environment: env,
    ...(input.preflightRunnerFactory === undefined ? {} : { runnerFactory: input.preflightRunnerFactory }) });
  const lifecycle = new RunRecordService({ database, clock, ids, resolveDescriptor: readableDescriptors.resolve,
    admitQueuedRun: run => runtimePreflight.admission.assertReady(runtimePreflight.runScope(run.envelope, run.input.parsed.value)),
    publishQueued: (run, publication) => {
      if (publication === undefined) throw new Error("queued run is missing its publication context");
      spanWriter.emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
      database.afterAuthorityCommit(() => { wakeForWork(run.envelope.workflow); });
    },
  });
  try {
    reconcileStartupCrash({ machine: machineAdmission, admission, database, lifecycle, lock: input.lifetimeLock, clock });
    prepareDashboardStartupQueue(replayWorkspace, database, lifecycle);
  } catch (error) {
    if (error instanceof AuthoritySourceClosureUnprovedError) custody.failedClosures.push(error);
    throw error;
  }
  profile.runtime.activity.registerCommandActivity(profile.token, startSettingsKeepAwake({ database, debugEvents }));
  return { descriptors, setHash, runtimePreflight, lifecycle };
}
