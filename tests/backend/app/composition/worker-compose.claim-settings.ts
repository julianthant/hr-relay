import { PREFERENCES_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import type { createWorkerCompositionTestWorld } from "../../../support/helpers/backend/worker-composition-world.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { SETTINGS_SCHEMA_HASH, derivePersistedSettingsFingerprint, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { settingsSetOperations } from "../../../support/fixtures/settings-operation-fixtures.js";
import { AuthorityDatabase, createCredentialStore } from "../../../support/helpers/admission-fixture.js";

type World = ReturnType<typeof createWorkerCompositionTestWorld>;

export function persistUnjournaledWorkerSettings({ reopen, stateRootFor }: World, repoRoot: string, clock: TestClock, patch: unknown) {
  patch = settingsSetOperations(patch);
  const patchFingerprint = deriveSettingsPatchFingerprint(patch);
  const command = {
    commandId: "33333333-3333-4333-8333-333333333333",
    requestedAt: "2026-08-28T12:00:00.000Z",
    requestedBy: "local-operator",
    source: "dashboard",
    family: "settings",
    type: "apply-settings",
    target: { expectedRevision: 1 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint, patch },
  };
  const baseline = reopen(stateRootFor(repoRoot), clock);
  try { command.target.expectedRevision = readSettings(baseline.authority).revision; } finally { baseline.close(); }
  return Object.freeze({ command, settingsFingerprint: derivePersistedSettingsFingerprint({ browser: { headless: false } }) });
}

export function persistJournaledWorkerSettings(
  world: World,
  { repoRoot, stateRoot }: { repoRoot: string; stateRoot: string },
  clock: TestClock,
  patch: unknown,
): void {
  const persisted = persistUnjournaledWorkerSettings(world, repoRoot, clock, patch);
  const database = AuthorityDatabase.open(
    { path: join(stateRoot, "state.db"), busyTimeoutMs: 250, migrationOwner: "unit-test" },
    { clock },
  );
  try {
    journalWorkerSettings(database, persisted, stateRoot, world.NOW);
    const record = readSettings(database.authority);
    const resolved = resolveConfigWithProvenance(record.settings, hostConfigFacts({}), clock, { stateRoot, artifactRoot: join(stateRoot, "artifacts") });
    database.withAuthorityTransaction((repositories) => {
      const configSnapshotId = "55555555-5555-4555-8555-555555555555";
      repositories.configSnapshots.insert({ ...PREFERENCES_SNAPSHOT,
        configSnapshotId,
        revision: record.revision,
        fingerprint: resolved.fingerprint,
        capturedAt: clock.now().toISOString(),
        capturedBy: "local-operator",
        config: resolved.config,
        provenance: resolved.provenance,
      });
      repositories.runtimeConfig.activate({
        settingsRevision: record.revision,
        settingsFingerprint: record.settingsFingerprint,
        configSnapshotId,
        configFingerprint: resolved.fingerprint,
        activatedAt: clock.now().toISOString(),
      });
    });
  } finally {
    database.close();
  }
}

export function journalWorkerSettings(
  database: AuthorityDatabase,
  persisted: ReturnType<typeof persistUnjournaledWorkerSettings>,
  stateRoot: string,
  NOW: string,
): void {
  const clock = manualClock(new Date(NOW));
  if (database.authority.runtimeConfig.get() === undefined) {
    const resolved = resolveConfigWithProvenance(readSettings(database.authority).settings, hostConfigFacts({}), clock, {
      stateRoot, artifactRoot: join(stateRoot, "artifacts"),
    });
    database.authority.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: randomUUID(), revision: readSettings(database.authority).revision,
      fingerprint: resolved.fingerprint, capturedAt: clock.now().toISOString(),
      capturedBy: "local-operator", config: resolved.config, provenance: resolved.provenance });
  }
  const result = executeSettingsCommand({
    authority: database, clock, ids: sequentialIdFactory("4"),
    settings: createSettingsApplicationExecutor(
      value => resolveConfigWithProvenance(value, hostConfigFacts({}), clock, { stateRoot, artifactRoot: join(stateRoot, "artifacts") }),
      createCredentialStore({ stateRoot }),
    ),
  }, persisted.command);
  assert.equal(result.state, "applied");
}
