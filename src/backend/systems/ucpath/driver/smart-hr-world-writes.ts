import { ucpathPendingSweepVerdict } from "../termination-verdict.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import {
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
  UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_TERMINATION_STAGED,
  UcpathCommitRefusedError,
  UcpathPendingSweepStagingSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathSmartHrFakeWorld } from "./smart-hr-fake.js";

const REVIEW_PENDING = ERROR_CATALOG.PENDING_TERMINATIONS.text;

export function worldSweep(world: UcpathSmartHrFakeWorld, half: string, observedAt: () => string):
  Pick<UcpathStoreDriver, "stagePendingTerminationSweep"> {
  return {
    async stagePendingTerminationSweep(input) {
      if (world.hypotheticalPendingGridIds === undefined) throw new Error(REVIEW_PENDING);
      const verdict = ucpathPendingSweepVerdict(input, {
        state: "read", emplId: world.emplId, rows: world.rows, scannedRowCount: world.rows.length,
        observedAt: input.observedSet.observedAt, pendingGridIds: [...world.hypotheticalPendingGridIds],
        ...(world.employmentRecordsReadable ? { employmentRecords: world.employmentRecords } : {}),
      });
      if (verdict.state !== "absent") {
        throw new Error(`${half} current rows do not exactly match the machine-observed pending set; refusing before selection`);
      }
      const selected = input.observedSet.eligible.map((row) => ({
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
      if (id === UCPATH_SMART_HR_DELETE_SELECTED_BUTTON && world.hypotheticalPendingGridIds === undefined) {
        throw new Error(REVIEW_PENDING);
      }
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
        delete world.hypotheticalPendingGridIds;
        delete world.stagedSweepTransactionIds;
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
        world.employmentRecords.push({
          transactionId: world.nextTransactionId, emplRecord: staged.emplRecord, positionNumber: world.effectivePosition,
          comments: staged.initiatorComments, initiatorComments: staged.initiatorComments,
        });
      }
      return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
    },
  };
}
