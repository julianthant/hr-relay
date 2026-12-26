import type { z } from "zod";
import type { EidSchema } from "../../rules/identity/ids.js";
import type { CompensationTarget, CompensationSourceSchema, CompensationStagedSchema, CompensationProbeReadSchema } from "./ucpath-compensation.js";
import type { SctProof, SctTarget, SctStaged, SctPayrollSnapshot, SctVerdict } from "./ucpath-salary-cost-transfer.js";
import type { SalaryCostTransferRequest } from "../workflows/salary-cost-transfer/input.js";
import type { TransactionEmployeeInput, TransactionEmployeeResult } from "../systems/ucpath/read-transaction-employee.js";
import type { UcpathHireDriver } from "./ucpath-hire.js";
import type { UcpathOathDriver } from "./ucpath-oath-signature.js";
import type { UcpathPayPathDriver, UcpathPayPathObservations } from "./ucpath-paypath.js";
import type { UcpathExactTransactionInput, UcpathExactTransactionRead } from "../systems/ucpath/read-exact-transaction.js";
import type { MutationCapability, SystemDriver } from "./driver.js";
import type { UcpathContactObservations, UcpathEmergencyContactDriver } from "./ucpath-emergency-contact.js";
import type {
  UcpathPersonOrgDriver,
  UcpathPersonOrgFields,
  UcpathPersonOrgObservations,
  UcpathPersonOrgScreens,
  UcpathPersonOrgStates,
} from "./ucpath-person-org.js";
import type {
  UcpathSmartHrObservations,
  UcpathSmartHrScreens,
  UcpathSmartHrStates,
  UcpathSmartHrTerminationDriver,
} from "./ucpath-smart-hr-termination.js";

type UcpathNavigationDriver = SystemDriver<
  "ucpath",
  UcpathPersonOrgScreens | UcpathSmartHrScreens,
  UcpathPersonOrgStates | UcpathSmartHrStates,
  UcpathPersonOrgFields,
  UcpathPersonOrgObservations & UcpathSmartHrObservations & UcpathContactObservations & UcpathPayPathObservations & {
    "ucpath.salary-cost-transfer.displayed-name": string;
    "ucpath.hire.displayed-name": string; "ucpath.oath.displayed-eid": string }
>;

interface UcpathCompensationDriver {
  readCompensationSource(input: Readonly<{ emplId: z.output<typeof EidSchema> }>, capture: () => Promise<void>): Promise<z.output<typeof CompensationSourceSchema>>;
  stageCompensation(input: CompensationTarget, capture: () => Promise<void>): Promise<z.output<typeof CompensationStagedSchema>>;
  probeCompensation(input: CompensationTarget): Promise<z.output<typeof CompensationProbeReadSchema>>;
  submitCompensation(input: CompensationTarget, capability: MutationCapability): Promise<void>;
  readCompensationReceipt(input: CompensationTarget): Promise<z.output<typeof CompensationProbeReadSchema>>;
}

export type UcpathStoreDriver =
  & UcpathNavigationDriver
  & Pick<UcpathPersonOrgDriver, "searchPersonOrg" | "searchPersonMatch" | "readJobSummary">
  & UcpathSmartHrTerminationDriver
  & { readExactTransaction(input: UcpathExactTransactionInput): Promise<UcpathExactTransactionRead> }
  & { readTransactionEmployee(input: z.input<typeof TransactionEmployeeInput>): Promise<z.output<typeof TransactionEmployeeResult>> }
  & UcpathEmergencyContactDriver
  & UcpathHireDriver
  & UcpathOathDriver
  & {
    readSalaryCostTransferPayroll(input: z.output<typeof SalaryCostTransferRequest>): Promise<z.output<typeof SctPayrollSnapshot>>;
    stageSalaryCostTransfer(input: z.output<typeof SctTarget>): Promise<z.output<typeof SctStaged>>;
    probeSalaryCostTransfer(input: z.output<typeof SctTarget>): Promise<z.output<typeof SctVerdict>>;
    commitSalaryCostTransfer(input: z.output<typeof SctTarget>, capability: MutationCapability): Promise<z.output<typeof SctProof>>;
    readSalaryCostTransferSubject(): Promise<string>;
  }
  & UcpathPayPathDriver
  & UcpathCompensationDriver;
