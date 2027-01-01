import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { CanonicalPauseRequestSchema } from "../../../../src/backend/storage/sqlite/run-store-contracts.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { CommandIdSchema, FingerprintSchema, IsoInstantSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import type { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../fixtures/write-sequencer-contracts.js";
export type Boundary = "quit" | "worker" | "running withdrawal" | "all" | "validating" | "running" | "withdraw" | "released" | "raced" | "overlap";
type Fact = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];
export const claimFaults = ["missing fact", "wrong worker", "stale claim", "duplicate fact"];
export function corruptClaim(facts: Fact[], fault: string, generation?: number): Fact[] {
  const latest = facts.filter(row => row.fact.kind === "claimed").at(generation === undefined ? -1 : generation - 1);
  assert.ok(latest?.fact.kind === "claimed");
  if (fault === "missing probe finish") return facts.slice(0, -1);
  if (fault === "missing fact") return facts.filter(row => row !== latest);
  if (fault === "duplicate fact") return [...facts, latest];
  if (fault === "wrong worker") {
    const workerId = WorkerIdSchema.parse("different-worker");
    return facts.map(row => row === latest ? { ...row, fact: { ...latest.fact, workerId } } : row);
  }
  if (fault === "stale claim") {
    const at = IsoInstantSchema.parse("2000-01-01T00:00:00.000Z");
    return facts.map(row => row === latest ? { ...row, fact: { ...latest.fact, at } } : row);
  }
  return facts;
}
export function assertPauseProof(reopened: AuthorityDatabase, lifecycle: ReturnType<typeof testRunService>,
  { queued, pause, boundary }: { queued: RunRecord; pause: RunRecord; boundary: Boundary | undefined },
  parkedIntent: (database: AuthorityDatabase) => WriteIntentRecord) {
  assert.ok(pause.pause);
  const proof = claimRevisionProof(reopened, queued, pause, boundary);
  const pending = parkedIntent(reopened);
  const withdrawals = boundary === "withdraw" || boundary === "released" || boundary === "worker" || boundary === "running withdrawal";
  const extra = withdrawals ? ["missing Resume", "ambiguous Resume", "missing outcome", "stale outcome", "wrong outcome"] : [];
  if (withdrawals || boundary === "quit" || pause.pause.origin === "operator") extra.push("missing Pause audit", "stale Pause audit");
  const wrongId = CommandIdSchema.parse(lifecycleCommandId("operator-pause", pause.pause.commandId));
  const wrongOrigin = pause.pause.origin === "operator" ? "shutdown" : "operator";
  for (const hidden of [...proof.values(), ...extra, ...claimFaults, ...claimFaults.map(key => "park " + key), "first worker", "wrong origin", "duplicate generation"]) {
    const transaction = reopened.withAuthorityTransaction.bind(reopened);
    const intercept = vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
      <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories =>
        work(pauseRepositories(repositories, { boundary, hidden, wrongId, wrongOrigin, generation: queued.claimGeneration }))));
    try {
      assert.deepEqual(lifecycle.resumePaused({ commandId: randomUUID(), runId, expectedVersion: pause.version }),
        { state: "refused", refusal: { reason: "policy-refused" } });
      assert.deepEqual(reopened.authority.runs.get(runId), pause);
      assert.deepEqual(parkedIntent(reopened), pending);
    } finally { intercept.mockRestore(); }
  }
  return proof;
}
function pauseRevisionProof(reopened: AuthorityDatabase, queued: RunRecord, pause: RunRecord, boundary: Boundary | undefined) {
  assert.ok(pause.pause);
  const journal = reopened.authority.lifecycleJournal;
  const proof = new Map<string, string>();
  if (boundary !== undefined) {
    for (let version = queued.version + 1; version <= pause.version; version++) {
      const command = journal.findRunRevision(runId, version);
      assert.ok(command);
      proof.set(String(version), command.commandId);
    }
    assert.equal(journal.findRunRevision(runId, queued.version + 1)?.operation, "claim-next");
    const validation = queued.version + 2 + Number(boundary === "raced");
    const ack = pause.version - Number(boundary === "released");
    const pauseVersion = boundary === "raced" ? validation - 1 : boundary === "overlap" ? ack - 3 : boundary === "released" ? pause.version : ack - 1;
    assert.equal(journal.findRunRevision(runId, validation)?.operation, "worker-transition");
    assert.equal(journal.findRunRevision(runId, pauseVersion)?.commandId, pause.pause.commandId);
    assert.equal(journal.findRunRevision(runId, ack)?.operation, "acknowledge-pause");
    assert.equal(journal.findRunRevision(runId, ack)?.commandId, lifecycleCommandId("executor-pause", {
      runId, generation: pause.claimGeneration, ...(boundary === "released" ? {} : { commandId: pause.pause.commandId }),
    }));
    assert.equal(reopened.authority.runStateFacts.list(runId).filter(row => row.fact.kind === "claimed").length, pause.claimGeneration);
  } else assert.equal(journal.findRunRevision(runId, pause.version)?.commandId, pause.pause.commandId);
  return proof;
}

function claimRevisionProof(reopened: AuthorityDatabase, queued: RunRecord, pause: RunRecord, boundary: Boundary | undefined) {
  const proof = pauseRevisionProof(reopened, queued, pause, boundary);
  const journal = reopened.authority.lifecycleJournal;
  for (let version = 2; version < queued.version; version++) {
    const command = journal.findRunRevision(runId, version);
    if (command?.operation === "claim-next") proof.set(String(version), command.commandId);
  }
  assert.equal([...proof.values()].filter(id => {
    const command = journal.getCommand(id);
    return command && "operation" in command && command.operation === "claim-next";
  }).length, pause.claimGeneration);
  return proof;
}
function corruptPauseAudit(audit: ReturnType<AuthorityRepositories["commandAudits"]["findByCommand"]>, hidden: string, wrongId: ReturnType<typeof CommandIdSchema.parse>) {
  if (audit === undefined) return audit;
  if (isPauseCommand(audit.request.type)) {
    if (hidden === "missing Pause audit") return undefined;
    if (hidden === "stale Pause audit") return { ...audit, versionChanges: [] };
  }
  if (audit.request.family !== "run" || audit.request.type !== "resume") return audit;
  if (hidden === "missing outcome") return undefined;
  if (hidden === "stale outcome") return { ...audit, versionChanges: [] };
  if (hidden === "wrong outcome") return { ...audit, result: { ...audit.result, commandId: wrongId } };
  return audit;
}
function pauseRepositories(repositories: AuthorityRepositories,
  { boundary, hidden, wrongId, wrongOrigin, generation }: {
    boundary: Boundary | undefined; hidden: string; wrongId: ReturnType<typeof CommandIdSchema.parse>; wrongOrigin: "shutdown" | "operator"; generation: number;
  }): AuthorityRepositories {
  return {
    ...repositories,
    commands: { ...repositories.commands, listRunPauses: (id, version, applied) => boundary === "quit" && hidden === "missing Pause audit" && applied !== false
      ? [] : repositories.commands.listRunPauses(id, version, applied), listRunResumes: (id, version, appliedOnly) => {
      const sources = repositories.commands.listRunResumes(id, version, appliedOnly);
      if (hidden === "missing Resume") return [];
      return hidden === "ambiguous Resume" ? [...sources, ...sources] : sources;
    } },
    commandAudits: { ...repositories.commandAudits, findByCommand: id => {
      return corruptPauseAudit(repositories.commandAudits.findByCommand(id), hidden, wrongId);
    } },
    runStateFacts: { ...repositories.runStateFacts,
      list: id => hidden === "first worker" ? corruptClaim(repositories.runStateFacts.list(id), "wrong worker", 1)
        : hidden.startsWith("park ") ? corruptClaim(repositories.runStateFacts.list(id), hidden.slice(5), generation)
        : corruptClaim(repositories.runStateFacts.list(id), hidden) },
    lifecycleJournal: { ...repositories.lifecycleJournal,
      claimVersions: id => {
        const versions = repositories.lifecycleJournal.claimVersions(id);
        return hidden === "duplicate generation" ? [...versions, ...versions] : versions;
      },
      findRunPause: (id, version) => {
        const audit = repositories.lifecycleJournal.findRunPause(id, version);
        if (hidden !== "wrong origin" || !audit) return audit;
        const request = CanonicalPauseRequestSchema.parse({ commandId: audit.request.commandId, runId, expectedVersion: version - 1, origin: wrongOrigin });
        const requestFingerprint = FingerprintSchema.parse(runLifecycleRequestFingerprint("pause", request));
        return { ...audit, request: { ...audit.request, request, requestFingerprint } };
      },
      findAuditByCommand: id => id === hidden ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
  };
}
function isPauseCommand(type: string) {
  return type === "pause" || type === "pause-all" || type === "pause-all-and-quit" || type === "pause-worker";
}
