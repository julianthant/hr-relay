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

const FULL_SCAN = "SELECT * FROM runs ORDER BY id";
const CORRUPT = "UPDATE runs SET envelope_json='{}' WHERE id=?";
const TOUCH = "UPDATE runs SET id=id WHERE id=?";

function openedWith(start: unknown, runId: string): { opened: boolean | "refused"; scanned: boolean } {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    let opened: boolean | "refused";
    try { opened = openRun(start, runId); }
    catch (error) {
      expect(String(error)).toMatch(/failed to open authority database/u);
      opened = "refused";
    }
    return { opened, scanned: prepare.mock.calls.some(([sql]) => sql === FULL_SCAN) };
  } finally { prepare.mockRestore(); }
}

function change(path: string, sql: string, runId: string): void {
  using raw = new DatabaseSync(path);
  expect(raw.prepare(sql).run(runId).changes).toBe(1);
}

const unprovable = {
  "a gap in the change log": (path: string) => {
    using raw = new DatabaseSync(path);
    expect(raw.prepare("DELETE FROM authority_changes WHERE seq=(SELECT max(seq)-1 FROM authority_changes)").run().changes).toBe(1);
  },
  "a pruned change log": (path: string) => {
    using raw = new DatabaseSync(path);
    expect(raw.prepare("DELETE FROM authority_changes WHERE seq<(SELECT max(seq) FROM authority_changes)").run().changes).toBeGreaterThan(0);
  },
  "a moved schema": (path: string) => {
    using raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE lane_proof_probe(id INTEGER); DROP TABLE lane_proof_probe");
  },
} as const;

it("opens a lane on the owner's proved image without another stored run scan", async () => {
  await withStoredRun((start, runId) => {
    expect(openedWith(start, runId)).toEqual({ opened: true, scanned: false });
  });
});

it("proves a lane opened after later commits from the change log without another stored run scan", async () => {
  await withStoredRun((start, runId) => {
    change(start.path, TOUCH, runId);
    expect(openedWith(start, runId)).toEqual({ opened: true, scanned: false });
  });
});

it("refuses a retained run altered after the owner proved its startup image", async () => {
  await withStoredRun((start, runId) => {
    change(start.path, CORRUPT, runId);
    expect(openedWith(start, runId)).toEqual({ opened: "refused", scanned: false });
  });
});

it("scans the stored runs when the startup proof is missing", async () => {
  await withStoredRun((start, runId) => {
    const request = { ...start };
    Reflect.deleteProperty(request, "startupProof");
    expect(openedWith(request, runId)).toEqual({ opened: true, scanned: true });
    change(start.path, CORRUPT, runId);
    expect(openedWith(request, runId)).toEqual({ opened: "refused", scanned: true });
  });
});

it.each(["a gap in the change log", "a pruned change log", "a moved schema"] as const)("scans the stored runs after %s and refuses an altered run", async (state) => {
  await withStoredRun((start, runId) => {
    for (let index = 0; index < 3; index++) change(start.path, TOUCH, runId);
    unprovable[state](start.path);
    expect(openedWith(start, runId)).toEqual({ opened: true, scanned: true });
  });
  await withStoredRun((start, runId) => {
    change(start.path, TOUCH, runId);
    change(start.path, CORRUPT, runId);
    change(start.path, TOUCH, runId);
    unprovable[state](start.path);
    expect(openedWith(start, runId)).toEqual({ opened: "refused", scanned: true });
  });
});
