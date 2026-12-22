import type { WriteSequencerRepositories } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { WriteAttemptRecord, WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";

export const overlay = <T extends object>(base: T, members: Partial<T>): T =>
  Object.create(base, Object.fromEntries(Object.entries(members).map(([key, value]) => [key, { value }]))) as T;

interface StaleView {
  readonly run: RunRecord;
  readonly intent: WriteIntentRecord;
  readonly attempt: WriteAttemptRecord;
  readonly runInSettlement: boolean;
}

export function staleAuthority() {
  const state: { view?: StaleView; refusals: unknown[] } = { refusals: [] };
  const authority = (database: AuthorityDatabase) => {
    const viewed = (repositories: WriteSequencerRepositories, settlement: boolean): WriteSequencerRepositories => {
      const view = state.view;
      if (view === undefined) return repositories;
      return overlay(repositories, {
        writeIntents: overlay(repositories.writeIntents, { findByPermanentKey: (system, key) =>
          key === view.intent.idempotencyKey ? view.intent : repositories.writeIntents.findByPermanentKey(system, key) }),
        ...(!settlement ? { writeAttempts: overlay(repositories.writeAttempts, { get: id =>
          id === view.attempt.writeAttemptId ? view.attempt : repositories.writeAttempts.get(id) }) } : {}),
        runCheckpoints: overlay(repositories.runCheckpoints, { latest: () => undefined }),
        runStateFacts: overlay(repositories.runStateFacts, { step: () => undefined }),
        ...(!settlement || view.runInSettlement ? { runs: overlay(repositories.runs, { get: runId =>
          runId === view.run.envelope.runId ? view.run : repositories.runs.get(runId) }) } : {}),
      });
    };
    const withAuthorityTransaction: typeof database.withAuthorityTransaction = work => database.withAuthorityTransaction(repositories => {
      try {
        return work(viewed(repositories, true) as typeof repositories);
      } catch (error) {
        if (state.view !== undefined) state.refusals.push(error);
        throw error;
      }
    });
    return new Proxy(database, { get: (target, key) => {
      if (key === "withAuthorityTransaction") return withAuthorityTransaction;
      if (key === "authority") return viewed(target.authority, false);
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) as unknown : value;
    } });
  };
  return { state, authority };
}
