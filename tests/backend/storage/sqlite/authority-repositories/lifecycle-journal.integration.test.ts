import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { it, vi } from "vitest";
import { composeProfileActivity } from "../../../../../src/backend/profiles/profile-runtime.js";
import { requireLifecycleApplied, RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { runLifecycleRequestFingerprint } from "../../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { editOpenStore, editStoredProof } from "../../../../support/helpers/backend/stored-proof-edit.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-run-seeds.js";
import { openAuthorityHarness } from "../../../../support/helpers/phase1f-executor-harness.js";

it("seeks one audit per unfinished run at shutdown despite a large settled journal", async () => {
  const fixture = await openAuthorityHarness();
  const { database, clock, profile } = fixture;
  try {
    const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
      publishQueued: () => { throw new Error("unexpected enqueue"); } });
    const finished = 256, active = 3;
    database.withAuthorityTransaction(({ runs }) => {
      for (let seed = 1; seed <= finished + active; seed++) {
        const run = runRecordOf({ seed, enqueuedAt: clock.now().toISOString() });
        runs.enqueue(run);
        if (seed <= finished) requireLifecycleApplied(lifecycle.transition({
          commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version,
          lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() },
        }));
      }
    });
    assert.deepEqual(database.authority.runs.countByTerminal(), { finished, active });
    using raw = new DatabaseSync(fixture.path, { readOnly: true });
    assert.ok(Number(raw.prepare("SELECT count(*) AS n FROM command_audits").get()?.n) >= finished);
    const activity = composeProfileActivity({ database, clock, lifecycle, admission: profile.admission,
      supervisor: { snapshot: () => [], stopAll: async () => [] } });
    const reads = vi.spyOn(StatementSync.prototype, "all");
    try {
      activity.requestShutdown(profile.admission.profileBinding.profileId);
      await activity.awaitCancellation();
      const queries = reads.mock.contexts.filter(statement => statement instanceof StatementSync).map(statement => statement.sourceSQL)
        .filter(sql => /FROM command_audits\b.*WHERE command_id = \?/u.test(sql));
      assert.equal(queries.length, active);
      for (const sql of new Set(queries)) {
        assert.match(sql, /INDEXED BY command_audits_command_idx/u);
        const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(randomUUID());
        assert.ok(plan.some(row => row.detail === "SEARCH command_audits USING INDEX command_audits_command_idx (command_id=?)"));
      }
      assert.equal(database.authority.runs.listByPauseState("paused").length, active);
    } finally { reads.mockRestore(); }
  } finally { await fixture.dispose(); }
});

it.each([
  ["pause", "native", "missing", "owner"], ["pause", "native", "older", "owner"],
  ["pause", "native", "missing", "duplicate"], ["pause", "native", "older", "duplicate"],
  ["resume", "native", "missing", "owner"], ["resume", "native", "older", "owner"],
  ["resume", "native", "missing", "duplicate"], ["resume", "native", "older", "duplicate"],
  ["resume", "projected", "missing", "duplicate"], ["resume", "projected", "older", "duplicate"],
] as const)("rejects tied %s outcomes in a %s lookup with a %s %s audit", async (operation, path, damage, placement) => {
  const fixture = await openAuthorityHarness();
  const { database, clock } = fixture;
  try {
    const journal = database.authority.lifecycleJournal;
    const service = testRunService(database, clock);
    const run = runRecordOf({ seed: 1, enqueuedAt: clock.now().toISOString() });
    database.authority.runs.enqueue(run);
    const { runId } = run.envelope;
    assert.deepEqual(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: run.version }),
      { state: "refused", refusal: { reason: "invalid-state" } });
    assert.equal(journal.findRunResume(runId), undefined);
    const pauseId = randomUUID();
    const paused = requireLifecycleApplied(service.pause({ commandId: pauseId, runId, expectedVersion: run.version }));
    const repeat = { commandId: randomUUID(), runId, expectedVersion: paused.version };
    assert.deepEqual(requireLifecycleApplied(service.pause(repeat)), paused);
    assert.equal(journal.findRunPause(runId, paused.version)?.request.commandId, pauseId);
    assert.equal(journal.findRunRevision(runId, paused.version)?.commandId, pauseId);

    const resumeId = randomUUID();
    const resumed = requireLifecycleApplied(service.resumePaused({ commandId: resumeId, runId, expectedVersion: paused.version }));
    const next = requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId, expectedVersion: resumed.version }));
    const current = operation === "pause" ? next
      : requireLifecycleApplied(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: next.version }));
    const lookup = () => operation === "pause" ? journal.findRunPause(runId, current.version) : journal.findRunResume(runId, current.version);
    const owner = lookup();
    assert.ok(owner?.result.kind === "run" && owner.result.appliedVersion === current.version);
    const ambiguity = { message: `run-${operation}-audit-ambiguous` };
    const changeVersion = (id: string, version: number) => editOpenStore(DatabaseSync, fixture, raw =>
      editStoredProof(raw, "command_audits_immutable",
        "UPDATE command_audits SET payload_json=json_set(payload_json,'$.result.appliedVersion',CAST(? AS INTEGER)) WHERE command_id=?",
        [String(version), id]));
    const previousId = operation === "pause" ? pauseId : resumeId;
    changeVersion(previousId, current.version);
    assert.throws(lookup, ambiguity);
    changeVersion(previousId, operation === "pause" ? paused.version : resumed.version);
    assert.deepEqual(lookup(), owner);
    const commandId = randomUUID();
    const request = { commandId, runId, expectedVersion: current.version - 1 };
    const command = { ...owner.request, commandId, request, requestFingerprint: runLifecycleRequestFingerprint(operation, request) };
    database.withAuthorityTransaction(() => {
      journal.insertCommand(command);
      journal.insertAudit({ ...owner, request: command, auditId: commandId });
    });
    assert.throws(lookup, ambiguity);
    const damagedId = placement === "owner" ? owner.request.commandId : commandId;
    if (damage === "missing") editOpenStore(DatabaseSync, fixture, raw =>
      editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [damagedId]));
    else changeVersion(damagedId, current.version - 1);
    if (path === "native") assert.throws(lookup, ambiguity);
    else database.withAuthorityReadSnapshot(() => {
      database.dashboard.summaryWorkflows();
      const reads = vi.spyOn(StatementSync.prototype, "all");
      try {
        assert.throws(lookup, ambiguity);
        const queries = reads.mock.contexts.filter(statement => statement instanceof StatementSync).map(statement => statement.sourceSQL);
        assert.ok(queries.some(sql => sql.includes("AS lookup_json") && sql.includes("ORDER BY commands.rowid")));
        assert.ok(!queries.some(sql => sql.includes("DESC LIMIT 2")));
      } finally { reads.mockRestore(); }
    });
  } finally { await fixture.dispose(); }
});
