import { NonNegativeIntSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { hasHeldWriteRecheckEvidence } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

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
type Revision = ReturnType<AuthorityRepositories["lifecycleJournal"]["runRevisions"]>[number];

function checkWaitingOmission({ authority, stopId, withChanges }: Evidence, sibling: string) {
  const journal = authority.lifecycleJournal;
  const cancelId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: sibling });
  const cancelled = journal.runRevisions(sibling).find(row => row.commandId === cancelId);
  assert.ok(cancelled?.position && cancelled.state === "terminal");
  const settlement = authority.runResults.getSettlement(sibling, cancelled.version);
  assert.ok(settlement);
  const terminal = terminalEvidenceResult(settlement.result);
  assert.ok(terminal?.kind === "lifecycle-evidence" && terminal.commandId === cancelId);
  const audit = authority.commandAudits.findByCommand(stopId);
  assert.ok(audit?.result.state === "applied");
  const remaining = audit.versionChanges.filter(({ target }) => target.family !== "run" || target.runId !== sibling);
  const positions = remaining.filter(change => Number(change.after) !== change.before).map(({ target }) => {
    assert.ok(target.family === "run");
    const id = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: target.runId });
    const row = journal.runRevisions(target.runId).find(entry => entry.commandId === id);
    assert.ok(row?.position);
    return row.position;
  });
  assert.ok(positions.length > 0);
  assert.equal(cancelled.position < Math.min(...positions), true, "omission moves the inferred Stop start past its own terminal settlement");
  const obscured = { lifecycleJournal: { ...journal, getCommand: (id: string) => id === cancelId ? undefined : journal.getCommand(id) } };
  for (const overrides of [{}, obscured]) assert.equal(withChanges(() => remaining, overrides), false);
}

function checkEndedSettlement(authority: AuthorityRepositories, sibling: string, commandId: string) {
  const settlement = authority.runResults.getSettlement(sibling, 3);
  assert.ok(settlement !== undefined, "ended sibling settlement present at revision 3");
  assert.equal(settlement.run.version, 3, "ended sibling settlement revision");
  assert.equal(settlement.run.envelope.runId === sibling, true, "ended sibling settlement target");
  assert.equal(settlement.run.completion === undefined, true, "ended sibling settlement has no completion");
  const { lifecycle } = settlement.run;
  assert.ok(lifecycle.state === "terminal", "ended sibling settlement terminal");
  assert.equal(lifecycle.outcome === "cancelled", true, "ended sibling settlement cancelled");
  const terminal = terminalEvidenceResult(settlement.result);
  assert.ok(terminal?.kind === "lifecycle-evidence", "ended sibling settlement evidence kind");
  assert.equal(terminal.commandId === commandId, true, "ended sibling settlement command identity");
  assert.equal(terminal.appliedVersion, 3, "ended sibling evidence revision");
  assert.equal(terminal.outcome === lifecycle.outcome, true, "ended sibling evidence outcome");
  const command = authority.lifecycleJournal.getCommand(commandId);
  assert.ok(command && "kind" in command && command.kind === "run-lifecycle", "ended sibling terminal command present");
  assert.equal(terminal.requestFingerprint === command.requestFingerprint, true, "ended sibling settlement fingerprint");
  const audit = authority.lifecycleJournal.findAuditByCommand(commandId);
  assert.ok(audit && "kind" in audit && audit.kind === "run-lifecycle" && audit.result.kind === "run", "ended sibling terminal audit present");
  assert.equal(terminal.auditId === audit.auditId, true, "ended sibling settlement audit identity");
  assert.equal(audit.result.terminal?.outcome === lifecycle.outcome, true, "ended sibling audited terminal outcome");
  assert.equal(audit.result.terminal?.endedAt === lifecycle.endedAt, true, "ended sibling audited terminal instant");
}

function checkEndedRevision(authority: AuthorityRepositories, sibling: string, row: Revision, index: number) {
  const label = `ended sibling revision ${index + 1}`;
  assert.equal(row.version, index + 1, `${label} version`);
  assert.equal(row.operation === ["create", "pause", "transition"][index], true, `${label} operation`);
  assert.equal(row.state === (index === 2 ? "terminal" : null), true, `${label} lifecycle state`);
  const journal = authority.lifecycleJournal;
  const command = journal.getCommand(row.commandId);
  assert.ok(command && "kind" in command && command.kind === "run-lifecycle", `${label} command present`);
  assert.equal(command.commandId === row.commandId, true, `${label} command identity`);
  assert.equal(command.operation === row.operation, true, `${label} command operation`);
  const audit = journal.findAuditByCommand(row.commandId);
  assert.ok(audit && "kind" in audit && audit.kind === "run-lifecycle" && audit.result.kind === "run", `${label} audit present`);
  assert.equal(String(audit.auditId) === row.commandId, true, `${label} audit identity`);
  assert.equal(canonicalJsonStringify(audit.request) === canonicalJsonStringify(command), true, `${label} audited command`);
  assert.equal(audit.result.runId === sibling, true, `${label} audited target`);
  assert.equal(audit.result.appliedVersion, index + 1, `${label} audited version`);
  assert.equal(audit.result.terminal !== undefined, index === 2, `${label} terminal evidence present`);
  const owner = index === 0 ? journal.findRunOrigin(sibling) : journal.findRunRevision(sibling, row.version);
  assert.ok(owner !== undefined, `${label} owner present`);
  assert.equal(owner?.commandId === row.commandId, true, `${label} owner identity`);
  assert.equal(canonicalJsonStringify(owner) === canonicalJsonStringify(command), true, `${label} owner command`);
}

function checkEndedSibling({ authority, stopId }: Evidence, sibling: string, endId: string) {
  const run = authority.runs.get(sibling);
  assert.ok(run !== undefined, "ended sibling present");
  assert.equal(run.version, 3, "ended sibling current revision");
  assert.equal(run.claimGeneration, 0, "ended sibling never claimed");
  assert.equal(run.completion === undefined, true, "ended sibling has no completion");
  const endCommand = lifecycleCommandId("operator-cancel", { commandId: endId, runId: sibling });
  checkEndedSettlement(authority, sibling, endCommand);
  const rows = authority.lifecycleJournal.runRevisions(sibling);
  assert.equal(rows.length, 3, "ended sibling revision count");
  const stop = authority.commandAudits.findByCommand(stopId);
  assert.ok(stop?.result.state === "applied", "later batch Stop audit present");
  assert.equal(stop.result.commandId === stopId, true, "later batch Stop audit identity");
  const source = authority.commands.get(stopId);
  assert.ok(source !== undefined, "later batch Stop command present");
  assert.equal(canonicalJsonStringify(stop.request) === canonicalJsonStringify(source), true, "later batch Stop audited command");
  assert.equal(stop.versionChanges.some(({ target }) => target.family === "run" && target.runId === sibling), false, "ended sibling omitted from later Stop changes");
  const changed = stop.versionChanges.filter(change => Number(change.after) !== change.before);
  assert.equal(changed.length, 2, "later batch Stop changed revision count");
  const positions = changed.map(({ target }) => {
    assert.ok(target.family === "run", "later batch Stop target family");
    const commandId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: target.runId });
    const revisions = authority.lifecycleJournal.runRevisions(target.runId).filter(row => row.commandId === commandId);
    assert.equal(revisions.length, 1, "later batch Stop command revision count");
    const position = revisions[0]?.position;
    assert.ok(position !== undefined && position !== null && position > 0, "later batch Stop position present");
    return position;
  });
  const [first, last] = positions;
  assert.ok(first !== undefined && last !== undefined, "later batch Stop positions present");
  assert.equal(first < last, true, "later batch Stop child precedes root");
  let previous = 0;
  for (const [index, row] of rows.entries()) {
    checkEndedRevision(authority, sibling, row, index);
    assert.ok(row.position !== null && row.position > previous, `ended sibling revision ${index + 1} position increases`);
    assert.equal(row.position < first, true, `ended sibling revision ${index + 1} precedes later Stop`);
    previous = row.position;
  }
  assert.equal(rows[2]?.commandId === endCommand, true, "ended sibling revision belongs to earlier cancellation");
}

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
    checkWaitingOmission(evidence, sibling);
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
  const verifyEndedSibling = (sibling: string, endId: string) => {
    checkEndedSibling(proof, sibling, endId);
    f.database.withAuthorityReadSnapshot(() => {
      f.database.dashboard.summaryWorkflows();
      checkEndedSibling(proof, sibling, endId);
    });
  };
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
  return { ...proof, withSiblingStopAt, verifySibling, verifyEndedSibling };
}
