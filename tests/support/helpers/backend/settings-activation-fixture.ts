import { releaseSeededWriteOwners } from "../timeline-write-fixture.js";
import { RunEnvelopeSchema } from "../../../../src/models/run/envelope.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint, type SettingsPatch } from "../../../../src/models/config/settings.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { createCredentialStore } from "../synthetic-storage-admission.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import type { CommandAuthority } from "../../../../src/backend/runs/commands/command-kernel.js";
import { RunRecordService, type CreateRunRequest, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { QUEUED_RUN } from "../../fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../registered-workflows.js";

function settingsResolver(root: string, clock: ReturnType<typeof manualClock>, isolateBrowser: boolean) {
  const host = hostConfigFacts({ HRAUTO_HOST_PRIMARY_DISPLAY: "2560x1440" });
  const resolveSettings = (value: unknown) => {
    const result = resolveConfigWithProvenance(value, host, clock);
    const configured = result;
    if (!isolateBrowser) return configured;
    const config = { ...configured.config, paths: { ...configured.config.paths, browserProfileRoot: join(root, "profiles"),
      downloadsDir: join(root, "downloads"), duoExtensionDir: join(root, "extension") },
      features: { ...configured.config.features, duoWebAuthn: false } };
    return { ...configured, config, fingerprint: FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(config))) };
  };
  return { host, resolveSettings };
}

function settingsRunService(database: AuthorityDatabase, clock: ReturnType<typeof manualClock>) {
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
  const published: string[] = [];
  const service = new RunRecordService({
    resolveDescriptor: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined,
    database, clock, ids: { uuid: randomUUID }, publishQueued: (run) => {
    emitter.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Settings proof" }));
    database.afterAuthorityCommit(() => published.push(run.envelope.runId));
  } });
  return { service, published };
}

export async function settingsFixture(isolateBrowser = false) {
  const profile = await createBoundProfileFixture();
  const root = profile.stateRoot;
  const path = profile.path;
  const clock = manualClock(new Date("2026-09-09T12:00:00.000Z"));
  const { host, resolveSettings } = settingsResolver(root, clock, isolateBrowser);
  const database = AuthorityDatabase.open({ path, busyTimeoutMs: 10, migrationOwner: "settings-proof" }, { clock });
  const resolved = resolveSettings({});
  const snapshot = { ...resolved, configSnapshotId: randomUUID(), revision: 1,
    capturedAt: clock.now().toISOString(), capturedBy: "local-operator" };
  database.authority.runtimeConfig.initialize(snapshot);
  let resolutions = 0;
  const credentials = createCredentialStore({ stateRoot: root });
  const settings = createSettingsApplicationExecutor((value) => {
    resolutions += 1; return resolveSettings(value);
  }, credentials);
  const command = (patch: SettingsPatch, expectedRevision: number = readSettings(database.authority).revision) => ({
    commandId: randomUUID(), family: "settings", type: "apply-settings", requestedAt: clock.now().toISOString(),
    requestedBy: "local-operator", source: "settings-surface", target: { expectedRevision },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  });
  const execute = (request: unknown, authority: CommandAuthority = database) => executeSettingsCommand({
    authority, settings, clock, ids: { uuid: randomUUID },
  }, request);
  const { service, published } = settingsRunService(database, clock);
  const request = (overrides: Partial<CreateRunRequest> = {}): CreateRunRequest => ({
    commandId: randomUUID(), code: "pl", matchKey: "settings-proof", workflow: "person-lookup",
    descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
    configFingerprint: snapshot.fingerprint, configSnapshotId: snapshot.configSnapshotId,
    resolvedInstance: RunEnvelopeSchema.shape.resolvedInstance.parse(QUEUED_RUN.envelope.resolvedInstance), priority: "bulk", shape: "single", dryRun: false,
    input: QUEUED_RUN.input, runtimeConfig: selectRunRuntime(database.authority), ...overrides,
  });
  let databaseClosed = false;
  const closeDatabase = () => {
    if (databaseClosed) return;
    releaseSeededWriteOwners(database, clock.now().toISOString());
    database.close();
    databaseClosed = true;
  };
  return { root, path, clock, host, database, snapshot, service, request, command, execute, settings, credentials, published, closeDatabase,
    resolutions: () => resolutions,
    save: (patch: SettingsPatch) => execute(command(patch)),
    create: (overrides: Partial<CreateRunRequest> = {}) => requireLifecycleApplied(service.create(request(overrides))),
    close: async () => { closeDatabase(); await profile.close(); },
  };
}
