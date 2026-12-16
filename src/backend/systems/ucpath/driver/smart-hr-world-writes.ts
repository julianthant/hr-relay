import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import {
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
  UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_TERMINATION_STAGED,
  isUcpathTerminationInProgress,
  UcpathCommitRefusedError,
  UcpathPendingSweepStagingSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathTransactionRow } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathSmartHrFakeWorld } from "./smart-hr-fake.js";

export function worldSweep(world: UcpathSmartHrFakeWorld, half: string, observedAt: () => string):
  Pick<UcpathStoreDriver, "stagePendingTerminationSweep"> {
  return {
    async stagePendingTerminationSweep(input) {
      const ordered = [...world.rows].sort((left, right) =>
        left.transactionId.localeCompare(right.transactionId));
      const eligible = ordered.filter(isUcpathTerminationInProgress);
      const protectedRows = ordered.filter((row) => !isUcpathTerminationInProgress(row));
      const facts = (rows: readonly UcpathTransactionRow[]): string => JSON.stringify(rows.map((row) => [
        row.transactionId,
        row.emplId,
        row.action,
        row.approvalStatus,
        row.startDate,
        row.displayedName,
      ]));
      if (facts(eligible) !== facts(input.observedSet.eligible)
        || facts(protectedRows) !== facts(input.observedSet.protected)) {
        throw new Error(
          `${half} current rows do not exactly match the machine-observed pending set; refusing before selection`,
        );
      }
      const selected = eligible.map((row) => ({
        transactionType: "JOB",
        effectiveDate: row.startDate,
        displayedName: row.displayedName,
        emplId: row.emplId,
        action: "Terminatn",
        country: "United States",
        transactionId: row.transactionId,
      }));
      world.stagedSweepTransactionIds = selected.map((row) => row.transactionId);
      world.events.push(`select:${selected.map(({ effectiveDate }) => effectiveDate).join(",")}`);
      return UcpathPendingSweepStagingSchema.parse({
        stagedPageState: UCPATH_SMART_HR_TERMINATION_STAGED,
        emplId: input.emplId,
        observedName: world.displayedName,
        selected,
        observedAt: observedAt(),
      });
    },
  };
}

export function worldCommit(world: UcpathSmartHrFakeWorld, half: string):
  Pick<UcpathStoreDriver, "commit"> {
  return {
    async commit(id, capability: MutationCapability): Promise<UiActionProof> {
      assertMintedMutationCapability(capability);
      world.lastCapability = capability;
      if (id !== UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON
        && id !== UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) {
        throw new Error(`${half} refuses to commit through ${String(id)}`);
      }
      world.events.push(`commit:${String(id)}`);
      if (!world.commitPerformed) {
        throw new UcpathCommitRefusedError({
          elementId: id,
          refusal: "the world models UCPath rendering a refusal after the click",
        });
      }
      if (id === UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) {
        const selected = world.stagedSweepTransactionIds;
        if (selected === undefined) throw new Error(`${half} was asked to delete a set nothing staged`);
        const selectedIds = new Set(selected);
        world.rows = world.rows.filter((row) => !selectedIds.has(row.transactionId));
        world.employmentRecords = world.employmentRecords.filter(({ transactionId }) => !selectedIds.has(transactionId));
      } else {
        const staged = world.staged;
        if (staged === undefined) {
          throw new Error(`${half} was asked to submit a wizard nothing staged`);
        }
        world.rows = [...world.rows, {
          transactionId: world.nextTransactionId,
          emplId: staged.emplId,
          action: "TER",
          approvalStatus: "Pending",
          startDate: staged.effectiveDate,
          displayedName: world.displayedName,
        }];
        world.employmentRecords.push({ transactionId: world.nextTransactionId, emplRecord: staged.emplRecord });
      }
      return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
    },
  };
}
