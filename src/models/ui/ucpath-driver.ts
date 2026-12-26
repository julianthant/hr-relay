import type { z } from "zod";
import type { TransactionEmployeeInput, TransactionEmployeeResult } from "../systems/ucpath/read-transaction-employee.js";
import type { UcpathHireDriver } from "./ucpath-hire.js";
import type { UcpathOathDriver } from "./ucpath-oath-signature.js";
import type { UcpathPayPathDriver, UcpathPayPathObservations } from "./ucpath-paypath.js";
import type { UcpathExactTransactionInput, UcpathExactTransactionRead } from "../systems/ucpath/read-exact-transaction.js";
import type { SystemDriver } from "./driver.js";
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
  UcpathPersonOrgObservations & UcpathSmartHrObservations & UcpathContactObservations & UcpathPayPathObservations & { "ucpath.hire.displayed-name": string; "ucpath.oath.displayed-eid": string }
>;

export type UcpathStoreDriver =
  & UcpathNavigationDriver
  & Pick<UcpathPersonOrgDriver, "searchPersonOrg" | "searchPersonMatch" | "readJobSummary">
  & UcpathSmartHrTerminationDriver
  & { readExactTransaction(input: UcpathExactTransactionInput): Promise<UcpathExactTransactionRead> }
  & { readTransactionEmployee(input: z.input<typeof TransactionEmployeeInput>): Promise<z.output<typeof TransactionEmployeeResult>> }
  & UcpathEmergencyContactDriver
  & UcpathHireDriver
  & UcpathOathDriver
  & UcpathPayPathDriver;
