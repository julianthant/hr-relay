import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { admitReadLane, openReadLane, prepareReadLaneStart } from "../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

async function withStoredRun(check: (input: ReturnType<typeof prepareReadLaneStart>, runId: string) => void) {
  const profile = await createBoundProfileFixture();
  try {
    const open = () => AuthorityDatabase.open(profile.admission, {
      path: profile.path, busyTimeoutMs: 250, migrationOwner: "read-lane-proof-test",
    }, undefined, undefined, undefined, undefined, boundProfileCredentials(profile.admission));
    const run = runRecordOf({ seed: 1, workflow: "person-lookup" });
    const writer = open();
    try {
      writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      writer.authority.runs.enqueue(run);
    } finally { writer.close(); }
    const owner = open();
    try { check(prepareReadLaneStart(profile.admission, owner, "navigation"), run.envelope.runId); }
    finally { owner.close(); }
  } finally { await profile.close(); }
}

function openRun(start: unknown, runId: string) {
  const lane = admitReadLane(start);
  try {
    const { native } = openReadLane(lane, 250);
    try { return native.authority.runs.listPage({ offset: 0, limit: 5 }).some(run => run.envelope.runId === runId); }
    finally { native.close(); }
  } finally { lane.admission.release(); }
}

it("opens a lane on the owner's proved image without another stored run scan", async () => {
  await withStoredRun((start, runId) => {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(openRun(start, runId)).toBe(true);
      expect(prepare.mock.calls.map(([sql]) => sql)).not.toContain("SELECT * FROM runs ORDER BY id");
    } finally { prepare.mockRestore(); }
  });
});
