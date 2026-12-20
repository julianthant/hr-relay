import type { UcpathSalaryCostTransferDriver } from "./ucpath-salary-cost-transfer-driver.js";
import type { UcpathHireDriver } from "./ucpath-hire.js";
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
  UcpathPersonOrgObservations & UcpathSmartHrObservations & UcpathContactObservations & UcpathPayPathObservations & { "ucpath.salary-cost-transfer.displayed-name": string; "ucpath.hire.displayed-name": string }
>;

export type UcpathStoreDriver =
  & UcpathNavigationDriver
  & Pick<UcpathPersonOrgDriver, "searchPersonOrg" | "searchPersonMatch" | "readJobSummary">
  & UcpathSmartHrTerminationDriver
  & { readExactTransaction(input: UcpathExactTransactionInput): Promise<UcpathExactTransactionRead> }
  & UcpathEmergencyContactDriver
  & UcpathHireDriver
  & UcpathSalaryCostTransferDriver
  & UcpathPayPathDriver;
