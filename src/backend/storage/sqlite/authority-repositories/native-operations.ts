import type { DatabaseSync } from "node:sqlite";
import { RunCheckpointRecordSchema } from "../../../../models/workflow/checkpoint.js";
import { changeLogHighWater, readAuthorityChanges } from "../authority-change-admission.js";
import { readIntPragma } from "../authority-connection.js";
import { assertNativeSchema } from "../authority-inspection.js";
import {
  assertConfirmationPublication, assertRefreshedReceiptSettlement, assertTerminalEvidenceOwner, authenticatedPublicationDeletion, readConfirmationPublication,
  readDelegationRefreshCommands, readTimelineRun,
} from "../authority-run-evidence.js";
import { insertNativeCommand, settleNativeCommand } from "../command-record-row.js";
import { runIndex } from "../isolated-history-store.js";
import { executeNativeRunDeletion, prepareNativeRunDeletion } from "../native-run-deletion.js";
import { createRunCheckpointReads } from "../run-checkpoint-reads.js";
import { createRunSearchIndex } from "../run-search-index.js";
import { readRunSettlementRow } from "../run-settlement-row.js";
import { appendRunStateFact, createRunStateFacts } from "../run-state-facts.js";
import { countActivityConfirmations, selectTransactions } from "../transaction-selection.js";
import type { AuthorityConnection, AuthorityNativeOperations } from "./connection.js";

/** Binds the native-handle operations to the coordinator's open database. */
export function bindNativeOperations(database: DatabaseSync, parseNativeRow: AuthorityConnection["parseNativeRow"]): AuthorityNativeOperations {
  return Object.freeze({
    appendRunStateFact: appendRunStateFact.bind(undefined, database),
    assertConfirmationPublication: assertConfirmationPublication.bind(undefined, database),
    assertNativeSchema: assertNativeSchema.bind(undefined, database),
    assertRefreshedReceiptSettlement: assertRefreshedReceiptSettlement.bind(undefined, database),
    assertTerminalEvidenceOwner: assertTerminalEvidenceOwner.bind(undefined, database),
    authenticatedPublicationDeletion: authenticatedPublicationDeletion.bind(undefined, database),
    changeLogHighWater: changeLogHighWater.bind(undefined, database),
    countActivityConfirmations: countActivityConfirmations.bind(undefined, database),
    runSearch: () => {
      const index = createRunSearchIndex(database);
      return Object.freeze({ search: (...rest: Parameters<typeof index.search>) => index.search(...rest) });
    },
    executeNativeRunDeletion: executeNativeRunDeletion.bind(undefined, database),
    insertNativeCommand: insertNativeCommand.bind(undefined, database),
    prepareNativeRunDeletion: prepareNativeRunDeletion.bind(undefined, database),
    readAuthorityChanges: readAuthorityChanges.bind(undefined, database),
    readConfirmationPublication: readConfirmationPublication.bind(undefined, database),
    readDelegationRefreshCommands: readDelegationRefreshCommands.bind(undefined, database),
    readIntPragma: readIntPragma.bind(undefined, database),
    readRunSettlementRow: readRunSettlementRow.bind(undefined, database),
    readTimelineRun: readTimelineRun.bind(undefined, database),
    runIndex: runIndex.bind(undefined, database),
    selectTransactions: selectTransactions.bind(undefined, database),
    settleNativeCommand: settleNativeCommand.bind(undefined, database),
    runCheckpoints: createRunCheckpointReads(database, row => parseNativeRow("run_checkpoints", row, RunCheckpointRecordSchema)),
    runStateFacts: createRunStateFacts(database),
  });
}
