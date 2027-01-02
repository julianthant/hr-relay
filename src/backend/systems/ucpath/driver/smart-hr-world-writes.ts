import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import {
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
  UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UcpathCommitRefusedError,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathSmartHrFakeWorld } from "./smart-hr-fake.js";

export function worldCommit(world: UcpathSmartHrFakeWorld, half: string):
  Pick<UcpathStoreDriver, "commit"> {
  return {
    async commit(id, capability: MutationCapability): Promise<UiActionProof> {
      assertMintedMutationCapability(capability);
      if (id === UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) throw new Error(ERROR_CATALOG.PENDING_TERMINATIONS.text);
      world.lastCapability = capability;
      if (id !== UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON) {
        throw new Error(`${half} refuses to commit through ${String(id)}`);
      }
      world.events.push(`commit:${String(id)}`);
      if (!world.commitPerformed) {
        throw new UcpathCommitRefusedError({
          elementId: id,
          refusal: "the world models UCPath rendering a refusal after the click",
        });
      }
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
      return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
    },
  };
}
