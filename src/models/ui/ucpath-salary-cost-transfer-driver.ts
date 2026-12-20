import type { z } from "zod";
import { probeVerdictSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { SctProof, type SctTarget, type SctStaged, type SctPayrollSnapshot } from "./ucpath-salary-cost-transfer.js";
import type { SalaryCostTransferRequest } from "../workflows/salary-cost-transfer/input.js";
import type { MutationCapability } from "./driver.js";
export const SctVerdict = probeVerdictSchema(SctProof);
export interface UcpathSalaryCostTransferDriver {
  readSalaryCostTransferPayroll(input: z.output<typeof SalaryCostTransferRequest>): Promise<z.output<typeof SctPayrollSnapshot>>;
  stageSalaryCostTransfer(input: z.output<typeof SctTarget>): Promise<z.output<typeof SctStaged>>;
  probeSalaryCostTransfer(input: z.output<typeof SctTarget>): Promise<z.output<typeof SctVerdict>>;
  commitSalaryCostTransfer(input: z.output<typeof SctTarget>, capability: MutationCapability): Promise<z.output<typeof SctProof>>;
  readSalaryCostTransferSubject(): Promise<string>;
}
