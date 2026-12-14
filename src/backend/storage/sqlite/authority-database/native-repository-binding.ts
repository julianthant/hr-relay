import type { DatabaseSync } from "node:sqlite";
import { changeLogHighWater, readAuthorityChanges } from "../authority-change-admission.js";
import { assertTimelineOwner } from "../authority-run-evidence.js";
import type { AuthorityConnection } from "../authority-repositories/connection.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { createSettingsActivationRepositories } from "../settings-activation.js";
import { createGeneratedArtifactRepository } from "../generated-artifacts.js";
import { createImportedArtifactRepositories } from "../imported-artifacts.js";
import { createWorkbookLibraryRepository } from "../workbook-library-repository.js";
import { createTimelineRepository } from "../timeline-repository.js";
import { createFailureResolutionRepository } from "../failure-resolution.js";
import { createExclusiveSessionLeaseRepository } from "../exclusive-session-leases.js";
import { createOcrReviewRepository } from "../ocr-review.js";
import { createWorkerSlotRepository } from "../worker-slots.js";
import { createNotificationMetadataRepositories } from "../notification-publications.js";
import { publishLogAfterCommit, type TransactionState } from "./transaction-scope.js";

type NativeRepositoryState = Readonly<{
  database: DatabaseSync;
  state: TransactionState;
  changeKey: AuthorityDatabase["changeKey"];
  cursorOffset: () => number;
}>;

export type NativeRepositoryBinding = NativeRepositoryState & Readonly<{
  withReadSnapshot: AuthorityConnection["withReadSnapshot"];
  authorityWrite: AuthorityConnection["authorityWrite"];
  readRecord: AuthorityConnection["readRecord"];
}>;

export function bindNativeRepositories(connection: NativeRepositoryBinding) {
  const { database, withReadSnapshot: read, authorityWrite, readRecord, state, changeKey, cursorOffset } = connection;
  const settings = createSettingsActivationRepositories({ database, mutate: work => authorityWrite("settings", work), readRecord });
  const generated = createGeneratedArtifactRepository({ database, mutate: work => authorityWrite("artifacts", work) });
  const imports = createImportedArtifactRepositories({ database, mutate: work => authorityWrite("artifacts", work) });
  return {
    settings, generated, imports,
    workbooks: () => createWorkbookLibraryRepository({ database, read,
      changeKey: () => state.depth > 0 && state.mode !== "read" ? undefined : changeKey(),
      mutate: work => authorityWrite("workbook_library", work) }),
    timeline: () => createTimelineRepository({ database, read, cursorOffset,
      mutate: work => authorityWrite("run_evidence", work),
      assertOwner: (record, appending) => assertTimelineOwner(database, record, appending),
      assertDebugAppend: () => {
        if (state.debugAppendsOwnedByLogWriter) throw new Error("debug-log-writer-thread-required");
      },
      publishLog: (record, required) => publishLogAfterCommit(state, { kind: "append", record }, required),
      publishPrune: pruning => { publishLogAfterCommit(state, { kind: "prune", ...pruning }); },
    }),
    failureResolution: () => createFailureResolutionRepository({ database, mutate: work => authorityWrite("run_failures", work) }),
    exclusiveSessionLeases: () => createExclusiveSessionLeaseRepository({ database, read, mutate: work => authorityWrite("exclusive_session_leases", work) }),
    ocrReviews: () => createOcrReviewRepository({ database, read, mutate: authorityWrite }),
    workerSlots: () => createWorkerSlotRepository({ database, mutate: work => authorityWrite("worker_slots", work) }),
    notificationMetadata: () => createNotificationMetadataRepositories({ database, state, changeLogHighWater, readAuthorityChanges, mutate: (table, work) => {
      if (state.depth === 0 || state.mode !== "authority") throw new Error("notification-metadata-transaction-required");
      return authorityWrite(table, work);
    } }),
  };
}
