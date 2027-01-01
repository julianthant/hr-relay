import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../phase1c-contract-fixtures.js";
import { testRunService } from "../run-lifecycle-fixtures.js";
import { boundProfileCredentials } from "../../helpers/admission-fixture.js";
import type { PrepareJourney } from "../../helpers/backend/dashboard-journey-process.js";
import { runRecordOf } from "../../helpers/backend/dashboard-run-seeds.js";
import { personLookupDescriptor } from "../../helpers/registered-workflows.js";
import { bindFixtureLogFiles } from "../../helpers/storage/captured-logs.js";

export const SEARCH_PAGE_SIZE = 20;
const yesterday = systemClock.nowMs() - 24 * 60 * 60_000;
const searchRuns = Array.from({ length: SEARCH_PAGE_SIZE + 1 }, (_, index) => runRecordOf({
  seed: 4010 + index, descriptor: personLookupDescriptor, enqueuedAt: new Date(yesterday - index * 1_000).toISOString(),
  displayName: `Synthetic search run ${index + 1}`, dryRun: true,
}));

export const prepareSearchPages: PrepareJourney = profile => {
  const { admission, path } = profile;
  const credentials = boundProfileCredentials(admission);
  using store = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "search-palette-journey" }, { clock: systemClock, credentials });
  using _logs = bindFixtureLogFiles(store, profile);
  const config = resolveConfigWithProvenance({}, { primaryDisplay: null }, systemClock,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
  store.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, ...config, capturedAt: systemClock.now().toISOString() });
  const lifecycle = testRunService(store, systemClock);
  for (const { envelope, displayName, ...run } of searchRuns) {
    const { runId, enqueuedAt: endedAt } = envelope;
    assert.equal(store.authority.runs.enqueue({ ...run, displayName, envelope: { ...envelope, configFingerprint: config.fingerprint } }).state, "inserted");
    store.authority.runStateFacts.admit(runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: displayName ?? null, subtitle: null });
    assert.equal(lifecycle.transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt } }).state, "applied");
  }
};

export const searchPageRunIds = searchRuns.map(run => run.envelope.runId);
