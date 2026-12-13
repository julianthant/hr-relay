import { FrontendBootstrapWireSchema, type FrontendBootstrapWire } from "../../../../../src/models/dashboard/bootstrap.js";
import { StorageDoctorWireSchema } from "../../../../../src/models/dashboard/storage.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../../src/models/config/authority-schema-versions.js";
import type * as FixtureBootstrapTypes from "../../../fixtures/dashboard/fixture-bootstrap.js";
import type * as FixtureIdentityTypes from "../../../fixtures/dashboard/fixture-identity.js";

type Setup = {
  FIXTURE_BOOTSTRAP: typeof FixtureBootstrapTypes.FIXTURE_BOOTSTRAP;
  at: typeof FixtureIdentityTypes.at;
  uuidOf: typeof FixtureIdentityTypes.uuidOf;
};

function degradedSpanAuthority({ uuidOf }: Setup) {
  return {
    state: "degraded",
    streamRunCount: 11,
    liveRunCount: 7,
    deleted: [],
    problems: [
      { state: "missing", runId: uuidOf(402) },
      { state: "missing-span", runId: uuidOf(403) },
      {
        state: "malformed-authority",
        source: "archived",
        recordKey: "record-digest-8dc3",
        summary: "archived authority record failed strict parsing",
      },
      {
        state: "malformed",
        runId: uuidOf(404),
        table: "span_stream",
        summary: "queued root ordering is contradictory",
      },
    ],
  };
}

export function createFixtureStorageSetup(setup: Setup) {
  const { FIXTURE_BOOTSTRAP, at } = setup;
  const FIXTURE_STORAGE_DEGRADED_BOOTSTRAP: FrontendBootstrapWire =
    FrontendBootstrapWireSchema.parse({
      ...FIXTURE_BOOTSTRAP,
      storage: {
        authority: "unavailable" },
    });

  const FIXTURE_STORAGE_DOCTOR = StorageDoctorWireSchema.parse({
    recovery: { state: "clear" },
    authorityUpgrades: { state: "absent", reason: "journal-empty" },
    protectedSettings: { state: "unavailable", cause: { code: "authority-unavailable", summary: "protected settings fixture is unavailable" } },
    mode: "read-only",
    checkedAt: at(1),
    authority: {
      state: "healthy",
      schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
      authorityGeneration: 41,
      pageCount: 12,
    },
    counts: {
      state: "available",
      values: {
        pendingCommands: 0,
        unresolvedWriteIntents: 0,
        providerReservations: 0,
        artifactOutbox: 0,
      },
    },
    spanAuthority: degradedSpanAuthority(setup),
    backup: {
      state: "missing",
      cause: { code: "backup-missing", summary: "no verified backup is present" },
    },
    restoreCandidates: [],
    service: { state: "never-run", reason: "backup service has not run" },
  });

  return { FIXTURE_STORAGE_DEGRADED_BOOTSTRAP, FIXTURE_STORAGE_DOCTOR };
}
