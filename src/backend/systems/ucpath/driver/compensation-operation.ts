import type { Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { CompensationProbeReadSchema, CompensationStagedSchema, COMPENSATION_STAGED } from "../../../../models/ui/ucpath-compensation.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { compensationControls, assertCompensationIdentity, openCompensationRecord, compensationTransactionId } from "./compensation-controls.js";
import { readCompensationValues, fillCompensationValues } from "./compensation-values.js";
import { compensationSourceReader } from "./compensation-source.js";

const UNPROVED_RECEIPT = "Compensation submission requires an independent linked PayPath transaction-detail read proving the saved target";

export type CompensationOperations = Pick<UcpathStoreDriver, "readCompensationSource" | "stageCompensation" | "probeCompensation" | "submitCompensation" | "readCompensationReceipt">;

export function createCompensationOperations(assertCurrent: () => void, page: Page, clock: Clock): CompensationOperations {
  const controls = compensationControls(assertCurrent, page);
  return {
    readCompensationSource: compensationSourceReader(assertCurrent, page, clock),
    async probeCompensation(target) {
      await openCompensationRecord(controls, target);
      const id = await compensationTransactionId(controls);
      return CompensationProbeReadSchema.parse(id === "NEW" ? { state: "new", observedAt: clock.now().toISOString() }
        : { state: "unknown", reason: "An existing PayPath request requires reconciliation before a compensation change", observedAt: clock.now().toISOString() });
    },
    async stageCompensation(target, capture) {
      await openCompensationRecord(controls, target);
      await fillCompensationValues(controls, target, capture);
      const actual = await readCompensationValues(controls, target), displayedName = await assertCompensationIdentity(controls, target);
      return CompensationStagedSchema.parse({ pageStateId: COMPENSATION_STAGED, target: actual, displayedName, observedAt: clock.now().toISOString() });
    },
    async submitCompensation(target, capability) {
      assertMintedMutationCapability(capability);
      assertCurrent();
      await assertCompensationIdentity(controls, target);
      throw new Error(UNPROVED_RECEIPT);
    },
    async readCompensationReceipt() {
      assertCurrent();
      return CompensationProbeReadSchema.parse({ state: "unknown", reason: UNPROVED_RECEIPT, observedAt: clock.now().toISOString() });
    },
  };
}
