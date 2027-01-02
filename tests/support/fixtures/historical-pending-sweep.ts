import assert from "node:assert/strict";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { ucpathStore } from "../../../src/backend/systems/ucpath/task-registry.js";
import { ucpathPendingSweepVerdict, ucpathPendingTransactionSet } from "../../../src/backend/systems/ucpath/termination-verdict.js";
import { UcpathStagePendingTerminationSweep } from "../../../src/models/systems/ucpath/stage-pending-termination-sweep.js";
import { UcpathPendingSweepStagingSchema, type UcpathTransactionScan } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { defineTask } from "../../../src/workflow-kit/task.js";
import { defineBrowserStore, defineTaskStoreRegistry } from "../../../src/workflow-kit/task-registry.js";
import { COMPOSITION_EID, COMPOSITION_UCPATH_NAME } from "../helpers/separations-composition-data.js";
import { createDeterministicUcpathDriverRow } from "../helpers/ucpath-pending-row-fixtures.js";

export const historicalPendingRow = createDeterministicUcpathDriverRow(COMPOSITION_EID).transactionRow({
  transactionId: "T009000777", displayedName: COMPOSITION_UCPATH_NAME,
});

function historicalScan(scan: UcpathTransactionScan) {
  assert.ok(scan.state === "read" && scan.emplId === COMPOSITION_EID && scan.rows.length === 0);
  const { transactionId } = historicalPendingRow;
  return { ...scan, rows: [historicalPendingRow], scannedRowCount: 1, pendingGridIds: [transactionId],
    employmentRecords: [{ transactionId, emplRecord: "0", positionNumber: "40012345" }] };
}

export function historicalSweepRegistry() {
  const { driver, session, tasks } = ucpathStore;
  const { readPendingTerminationSet, probePendingTerminations, preparePendingTerminationSweep, clearPendingTerminations } = tasks;
  let recorded = false;
  const replacement = defineBrowserStore("ucpath", driver, session, {
    ...tasks,
    readPendingTerminationSet: defineTask(driver, readPendingTerminationSet.contract, {
      ...readPendingTerminationSet.impl,
      async run(args) {
        if (recorded) return readPendingTerminationSet.impl.run(args);
        return ucpathPendingTransactionSet(historicalScan(await args.ctx.driver.scanTerminationTransactions({ emplId: args.input.emplId })));
      },
    }),
    probePendingTerminations: defineTask(driver, probePendingTerminations.contract, {
      ...probePendingTerminations.impl,
      async run(args) {
        if (recorded) return probePendingTerminations.impl.run(args);
        const scan = await args.ctx.driver.scanTerminationTransactions({ emplId: args.input.emplId });
        return ucpathPendingSweepVerdict(args.input, historicalScan(scan));
      },
    }),
    preparePendingTerminationSweep: defineTask(driver, preparePendingTerminationSweep.contract, {
      ...preparePendingTerminationSweep.impl,
      async run({ input }) {
        assert.equal(recorded, false);
        assert.deepEqual(input.observedSet.eligible, [historicalPendingRow]);
        const example = UcpathPendingSweepStagingSchema.parse(UcpathStagePendingTerminationSweep.example);
        return UcpathPendingSweepStagingSchema.parse({ ...example, observedAt: input.observedSet.observedAt,
          selected: [{ ...example.selected[0], transactionId: historicalPendingRow.transactionId }] });
      },
    }),
    clearPendingTerminations: defineTask(driver, clearPendingTerminations.contract, {
      ...clearPendingTerminations.impl,
      async run({ input, ctx }) {
        assert.equal(recorded, false);
        const verdict = ucpathPendingSweepVerdict(input, await ctx.driver.scanTerminationTransactions({ emplId: input.emplId }));
        assert.ok(verdict.state === "present");
        assert.equal(verdict.proof.selectedTransactionIds, historicalPendingRow.transactionId);
        recorded = true;
        return { cleared: verdict.proof };
      },
    }),
  });
  return defineTaskStoreRegistry(taskStoreRegistry.stores.map(store => store.namespace === "ucpath" ? replacement : store), taskStoreRegistry.corpus);
}
