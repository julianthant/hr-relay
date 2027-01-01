import type { z } from "zod";
import { RunHistoryCommandSchema, type ClearRunHistoryResult } from "../../../models/dashboard/run-history.js";
import type { DeletedRunRecord } from "../../../models/run/deleted-run.js";
import type { RunRecord } from "../../../models/run/record.js";
import { RunLifecycleCommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { earlierSaveChecker } from "../../storage/sqlite/earlier-save.js";
import { RunDeletionRefusedError } from "../../storage/sqlite/native-run-deletion.js";
import { CanonicalDeleteRequestSchema, CanonicalPurgeRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { refused } from "./run-lifecycle-outcome.js";
import { RunJournal, type LifecycleJournalInspection } from "./run-journal.js";
import type { RunDeletionOutcome, RunPurgeOutcome } from "./run-record-service.js";

interface HistoryWrites {
  remove(repositories: AuthorityRepositories, request: unknown): DeletedRunRecord;
  purge(repositories: AuthorityRepositories, bundleId: string, now: string): ReturnType<AuthorityRepositories["diagnosticBundles"]["purge"]>;
}

export abstract class RunHistory extends RunJournal {
  readonly #historyWrites: HistoryWrites;

  constructor(writes: HistoryWrites, ...args: ConstructorParameters<typeof RunJournal>) {
    super(...args);
    this.#historyWrites = writes;
  }

  delete(input: unknown): RunDeletionOutcome {
    const request = CanonicalDeleteRequestSchema.parse(input);
    try {
      return this.deleteTree(request);
    } catch (error) {
      if (error instanceof RunDeletionRefusedError) return refused({ reason: error.reason });
      throw error;
    }
  }

  clearHistory(input: unknown): ClearRunHistoryResult {
    const request = RunHistoryCommandSchema.parse(input);
    try {
      return this.dependencies.database.withAuthorityTransaction((repositories): ClearRunHistoryResult => {
        const journal = this.inspectJournal(repositories, "clear-history", request, { kind: "none" });
        if (journal.state === "divergent") return { state: "refused", commandId: request.commandId, reason: "replay-divergent" };
        if (journal.state === "replay") {
          return this.replayHistoryDeletion(repositories, journal);
        }
        const runs = repositories.runs.listWorkflows().flatMap(workflow => repositories.runs.listByWorkflow(workflow));
        if (runs.some(run => run.lifecycle.state !== "terminal")) return { state: "refused", commandId: request.commandId, reason: "active-runs" };
        const leaves: RunRecord[] = [];
        const visited = new Set<string>();
        const collect = (run: RunRecord): void => {
          if (visited.has(run.envelope.runId)) throw new Error("run-history-parent-cycle");
          visited.add(run.envelope.runId);
          for (const child of repositories.runs.listChildren(run.envelope.runId)) collect(child);
          leaves.push(run);
        };
        for (const root of runs.filter(run => run.envelope.parent === undefined)) collect(root);
        if (visited.size !== runs.length) throw new Error("run-history-disconnected-members");
        const now = this.dependencies.clock.now().toISOString();
        const cascadeRunIds = leaves.map(run => run.envelope.runId);
        const deletions = leaves.map(run => ({ runId: run.envelope.runId, commandId: request.commandId, now, cascadeRunIds, origin: "storage" as const }));
        repositories.lifecycleJournal.insertCommand(journal.command);
        for (const deletion of deletions) repositories.runs.assertDeletionAllowed(deletion);
        for (const deletion of deletions) this.#historyWrites.remove(repositories, deletion);
        this.recordJournal(repositories, journal.command, { kind: "history-deletion", runIds: cascadeRunIds });
        return { state: "cleared", commandId: request.commandId, deletedRuns: leaves.length };
      });
    } catch (error) {
      if (error instanceof RunDeletionRefusedError) return { state: "refused", commandId: request.commandId, reason: error.reason };
      throw error;
    }
  }

  clearHistoryResult(input: unknown): ClearRunHistoryResult {
    const request = RunHistoryCommandSchema.parse(input);
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const repositories = this.dependencies.database.authority;
      const journal = this.inspectJournal(repositories, "clear-history", request, { kind: "none" });
      if (journal.state === "new") return { state: "not-recorded", commandId: request.commandId };
      if (journal.state === "divergent") return { state: "refused", commandId: request.commandId, reason: "replay-divergent" };
      return this.replayHistoryDeletion(repositories, journal);
    });
  }

  private replayHistoryDeletion(repositories: AuthorityRepositories, journal: Extract<LifecycleJournalInspection, { state: "replay" }>): ClearRunHistoryResult {
    if (journal.result.kind !== "history-deletion") throw new Error("run-history-replay-result-mismatch");
    for (const id of journal.result.runIds) {
      if (repositories.deletedRuns.get(id)?.commandId !== journal.command.commandId || repositories.runs.get(id) !== undefined)
        throw new Error("run-history-replay-tombstone-mismatch");
    }
    return { state: "cleared", commandId: journal.command.commandId, deletedRuns: journal.result.runIds.length };
  }

  purge(input: unknown): RunPurgeOutcome {
    const request = CanonicalPurgeRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction((repositories): RunPurgeOutcome => {
      const journal = this.inspectJournal(repositories, "purge", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayPurge(journal.result);
      const bundle = repositories.diagnosticBundles.get(request.bundleId);
      const now = this.dependencies.clock.now().toISOString();
      if (bundle !== undefined
        && (bundle.retention.kind !== "ordinary"
          || Date.parse(bundle.retention.purgeAfter) > Date.parse(now))) {
        return refused({ reason: "retention-not-due" });
      }
      const disposition = this.#historyWrites.purge(repositories, request.bundleId, now);
      const purged = disposition === "purged" ? 1 : 0;
      this.recordJournal(repositories, journal.command, {
        kind: "purge",
        evidenceClass: request.evidenceClass,
        purged,
      });
      return { state: "purged", evidenceClass: request.evidenceClass, purged };
    });
  }

  private deleteTree(request: z.infer<typeof CanonicalDeleteRequestSchema>): RunDeletionOutcome {
    return this.dependencies.database.withAuthorityTransaction((repositories): RunDeletionOutcome => {
      const journal = this.inspectJournal(repositories, "delete", request,
        { kind: "version", expectedVersion: request.expectedVersion });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayDeletion(repositories, journal.result);
      const existence = this.read(request.runId);
      if (existence.state === "deleted") return refused({ reason: "tombstoned" });
      if (existence.state === "absent") return existence;
      const { run } = existence;
      if (run.version !== request.expectedVersion) return refused({ reason: "conflict", currentVersion: run.version });
      if (run.envelope.parent !== undefined) return refused({ reason: "is-member" });
      if (run.lifecycle.state !== "terminal") return refused({ reason: "not-terminal" });
      const leaves: RunRecord[] = [];
      const visited = new Set<string>();
      const collect = (parent: RunRecord): void => {
        if (visited.has(parent.envelope.runId)) throw new Error(`cycle in run parent tree ${parent.envelope.runId}`);
        visited.add(parent.envelope.runId);
        for (const child of repositories.runs.listChildren(parent.envelope.runId)) collect(child);
        leaves.push(parent);
      };
      collect(run);
      const active = leaves.find(member => member.lifecycle.state !== "terminal");
      if (active !== undefined) return refused({ reason: "tree-non-terminal", runId: active.envelope.runId });
      const earlier = earlierSaveChecker(repositories);
      if (leaves.some(member => earlier(member).state === "unresolved")) return refused({ reason: "unresolved-write" });
      const now = this.dependencies.clock.now().toISOString();
      const requests = leaves.map(member => ({ runId: member.envelope.runId, commandId: request.commandId,
        now, cascadeRunIds: leaves.map(member => member.envelope.runId), origin: "queue" as const }));
      repositories.lifecycleJournal.insertCommand(journal.command);
      for (const deletion of requests) repositories.runs.assertDeletionAllowed(deletion);
      const tombstones = requests.map(deletion => this.#historyWrites.remove(repositories, deletion));
      this.recordJournal(repositories, journal.command, { kind: "deletion", runIds: tombstones.map(tombstone => tombstone.runId) });
      return { state: "deleted", tombstones };
    });
  }

  private replayDeletion(
    repositories: AuthorityRepositories,
    result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"],
  ): RunDeletionOutcome {
    if (result.kind !== "deletion") throw new Error(`expected a deletion replay, found ${result.kind}`);
    const tombstones = result.runIds.map((runId) => {
      const tombstone = repositories.deletedRuns.get(runId);
      if (tombstone === undefined) {
        throw new Error(`applied deletion command names ${runId}, which has no tombstone`);
      }
      return tombstone;
    });
    return { state: "applied-already", tombstones };
  }

  private replayPurge(
    result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"],
  ): RunPurgeOutcome {
    if (result.kind !== "purge" || result.evidenceClass !== "diagnostic-bundle") {
      throw new Error(`expected a diagnostic-bundle purge replay, found ${result.kind}`);
    }
    return {
      state: "applied-already",
      evidenceClass: "diagnostic-bundle",
      purged: result.purged,
    };
  }
}
