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

export function heldStopEvidence(f: Member, stopId: string) {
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
  const withSiblingStopAt = (rootRunId: string, sibling: string, offset: number) => {
    const { lifecycleJournal } = authority;
    const cancelId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: rootRunId });
    const stop = lifecycleJournal.runRevisions(rootRunId).find(entry => entry.commandId === cancelId);
    assert.ok(stop?.position);
    const position = stop.position + offset;
    return proved({ lifecycleJournal: { ...lifecycleJournal, runRevisions: id => lifecycleJournal.runRevisions(id)
      .map(entry => id === sibling && entry.operation === "transition" ? { ...entry, position } : entry) } });
  };
  const inSnapshot = () => f.database.withAuthorityReadSnapshot(() => {
    f.database.dashboard.summaryWorkflows();
    return proved();
  });
  return { proved, audited, withChanges, withSiblingStopAt, inSnapshot };
}
