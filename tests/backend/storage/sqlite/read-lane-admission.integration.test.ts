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

it.each(["changed", "missing"] as const)("scans the stored runs when the startup proof is %s", async (state) => {
  await withStoredRun((start, runId) => {
    const request = { ...start };
    if (state === "missing") Reflect.deleteProperty(request, "startupProof");
    else {
      using raw = new DatabaseSync(start.path);
      expect(raw.prepare("UPDATE runs SET id=id WHERE id=?").run(runId).changes).toBe(1);
    }
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(openRun(request, runId)).toBe(true);
      expect(prepare.mock.calls.map(([sql]) => sql)).toContain("SELECT * FROM runs ORDER BY id");
    } finally { prepare.mockRestore(); }
  });
});

it("scans and refuses a retained run altered after the owner proved its startup image", async () => {
  await withStoredRun((start, runId) => {
    using raw = new DatabaseSync(start.path);
    expect(raw.prepare("UPDATE runs SET envelope_json='{}' WHERE id=?").run(runId).changes).toBe(1);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(() => openRun(start, runId)).toThrow(/failed to open authority database/u);
      expect(prepare.mock.calls.map(([sql]) => sql)).toContain("SELECT * FROM runs ORDER BY id");
    } finally { prepare.mockRestore(); }
  });
});
