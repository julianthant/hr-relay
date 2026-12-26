import type { Page } from "playwright";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { sctPage } from "./salary-cost-transfer-page.js";
import { readSctPayroll } from "./salary-cost-transfer-payroll.js";

type UcpathSalaryCostTransferDriver = Pick<UcpathStoreDriver,
  "readSalaryCostTransferPayroll" | "stageSalaryCostTransfer" | "probeSalaryCostTransfer" | "commitSalaryCostTransfer" | "readSalaryCostTransferSubject">;

async function refuse(): Promise<never> {
  throw new Error("SCT_SUBJECT_UNVERIFIED: UCPath has no verified independent employee observation on this transfer page. No action was taken.");
}
export const unavailableSctOperations: UcpathSalaryCostTransferDriver = {
  readSalaryCostTransferPayroll: refuse, stageSalaryCostTransfer: refuse, commitSalaryCostTransfer: refuse,
  readSalaryCostTransferSubject: refuse, probeSalaryCostTransfer: refuse,
};
export function createSctOperations(assertCurrent: () => void, page: Page, clock: Clock): UcpathSalaryCostTransferDriver {
  return {
    ...unavailableSctOperations,
    async readSalaryCostTransferPayroll(input) { return readSctPayroll(sctPage(assertCurrent, page), input, clock); },
    async probeSalaryCostTransfer() {
      assertCurrent();
      return { state: "unknown", reason: "Relay cannot verify the employee or reopen the exact transfer. Check Review Salary Cost Transfer in UCPath before continuing.",
        observedAt: IsoInstantSchema.parse(clock.now().toISOString()) };
    },
  };
}
