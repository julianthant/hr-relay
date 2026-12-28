import { NonNegativeIntSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { hasHeldWriteRecheckEvidence } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";

export type StopAudit = NonNullable<ReturnType<AuthorityRepositories["commandAudits"]["findByCommand"]>>;
type Member = Readonly<{ database: AuthorityDatabase; runId: string; current(id: string): RunRecord;
  resolve(id: string): AnyWorkflowDescriptor | undefined }>;

function evidence(f: Member, stopId: string) {
  const { authority } = f.database;
  const run = f.current(f.runId);
  const proved = (overrides: Partial<AuthorityRepositories> = {}) =>
    hasHeldWriteRecheckEvidence({ ...authority, ...overrides }, run, f.resolve(run.envelope.workflow));
  const audited = (change: (audit: StopAudit) => StopAudit, overrides: Partial<AuthorityRepositories> = {}) =>
    proved({ ...overrides, commandAudits: { ...authority.commandAudits, findByCommand: id => {
      const audit = authority.commandAudits.findByCommand(id);
      return audit && id === stopId ? change(audit) : audit;
    } } });
  const withChanges = (change: (changes: StopAudit["versionChanges"]) => StopAudit["versionChanges"], overrides: Partial<AuthorityRepositories> = {}) =>
    audited(audit => {
      assert.ok(audit.result.state === "applied");
      const versionChanges = change(audit.versionChanges);
      return { ...audit, versionChanges, result: { ...audit.result, affectedTargets: versionChanges.map(({ target }) => target) } };
    }, overrides);
  const inSnapshot = () => f.database.withAuthorityReadSnapshot(() => {
    f.database.dashboard.summaryWorkflows();
    return proved();
  });
  return { proved, audited, withChanges, inSnapshot, authority, stopId };
}

type Evidence = ReturnType<typeof evidence>;
type Sibling = { root: string; sibling: string; state: string };

function checkSibling(evidence: Evidence, { root, sibling, state }: Sibling) {
  const { authority, proved, withChanges, stopId } = evidence;
  const journal = authority.lifecycleJournal;
  const rows = journal.runRevisions(sibling);
  const cancelId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: sibling });
  const omit = (changes: StopAudit["versionChanges"]) => changes.filter(({ target }) => target.family !== "run" || target.runId !== sibling);
  const without = (commandId: string) => ({ lifecycleJournal: { ...journal,
    getCommand: (id: string) => id === commandId ? undefined : journal.getCommand(id),
    runRevisions: (id: string) => journal.runRevisions(id).filter(row => row.commandId !== commandId) } });
  const origin = rows.find(row => row.operation === "create");
  assert.ok(origin);
  assert.equal(withChanges(omit, without(origin.commandId)), false);
  if (state === "ended") {
    const end = rows.find(row => row.operation === "transition" && row.state === "terminal");
    assert.ok(end);
    assert.equal(proved(without(end.commandId)), false);
    assert.equal(proved({ runResults: { ...authority.runResults, getSettlement: (id, version) =>
      id === sibling ? undefined : authority.runResults.getSettlement(id, version) } }), false);
    return;
  }
  if (state === "waiting") {
    assert.equal(withChanges(omit, without(cancelId)), false);
    const parent = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: root });
    const position = journal.runRevisions(root).find(row => row.commandId === parent)?.position;
    assert.ok(position);
    for (const offset of [0, 1]) assert.equal(proved({ lifecycleJournal: { ...journal, runRevisions: id =>
      journal.runRevisions(id).map(row => row.commandId === cancelId ? { ...row, position: position + offset } : row) } }), false);
    return;
  }
  checkClaim(evidence, sibling, state);
}

function checkClaim({ authority, proved, withChanges }: Evidence, sibling: string, state: string) {
  const journal = authority.lifecycleJournal, rows = journal.runRevisions(sibling);
  const claim = rows.find(row => row.operation === "claim-next");
  assert.ok(claim);
  assert.equal(proved({ runStateFacts: { ...authority.runStateFacts, list: id =>
    authority.runStateFacts.list(id).filter(row => id !== sibling || row.fact.kind !== "claimed") } }), false);
  for (const row of rows.filter(entry => entry.version >= claim.version && entry.operation !== "transition")) {
    assert.equal(proved({ lifecycleJournal: { ...journal, findAuditByCommand: id =>
      id === row.commandId ? undefined : journal.findAuditByCommand(id) } }), false);
    assert.equal(proved({ lifecycleJournal: { ...journal, findAuditByCommand: id => {
      const audit = journal.findAuditByCommand(id);
      if (id !== row.commandId || !audit || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run") return audit;
      return { ...audit, result: { ...audit.result, appliedVersion: PositiveIntSchema.parse(row.version + 1) } };
    } } }), false);
  }
  if (state === "already stopping") return;
  for (const by of [1, 2]) {
    const rollback = (changes: StopAudit["versionChanges"]) => changes.map(change => change.target.family === "run" && change.target.runId === sibling
      ? { ...change, before: NonNegativeIntSchema.parse(change.before - by), after: PositiveIntSchema.parse(change.after - by) } : change);
    assert.equal(withChanges(rollback), false);
    const renewal = rows.findLast(row => row.operation === "renew-claim");
    assert.ok(renewal);
    assert.equal(withChanges(rollback, { lifecycleJournal: { ...journal,
      getCommand: id => id === renewal.commandId ? undefined : journal.getCommand(id),
      runRevisions: id => journal.runRevisions(id).filter(row => row.commandId !== renewal.commandId) } }), false);
  }
}

export function heldStopEvidence(f: Member, stopId: string) {
  const proof = evidence(f, stopId);
  const { authority, proved } = proof;
  const verifySibling = (root: string, sibling: string, state: string) => {
    checkSibling(proof, { root, sibling, state });
    f.database.withAuthorityReadSnapshot(() => {
      f.database.dashboard.summaryWorkflows();
      checkSibling(proof, { root, sibling, state });
    });
  };
  const withSiblingStopAt = (rootRunId: string, sibling: string, offset: number) => {
    const { lifecycleJournal } = authority;
    const cancelId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: rootRunId });
    const stop = lifecycleJournal.runRevisions(rootRunId).find(entry => entry.commandId === cancelId);
    assert.ok(stop?.position);
    const childId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: f.runId });
    const child = lifecycleJournal.runRevisions(f.runId).find(entry => entry.commandId === childId);
    assert.ok(child?.position);
    const scale = 10, position = (offset < 0 ? child.position : stop.position) * scale + offset;
    const prior = lifecycleJournal.runRevisions(sibling).find(entry => entry.operation === "transition");
    assert.ok(prior);
    const latest = f.current(sibling).version;
    return proved({ lifecycleJournal: { ...lifecycleJournal, runRevisions: id => lifecycleJournal.runRevisions(id)
      .map(entry => {
        if (id === sibling && entry.version >= prior.version) return { ...entry, position: position + entry.version - (offset < 0 ? latest : prior.version) };
        return { ...entry, position: entry.position === null ? null : entry.position * scale };
      }) } });
  };
  return { ...proof, withSiblingStopAt, verifySibling };
}
