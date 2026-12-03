import type { UcpathHireDriver } from "./ucpath-hire.js";
import type { UcpathPayPathDriver, UcpathPayPathObservations } from "./ucpath-paypath.js";
import type { UcpathExactTransactionInput, UcpathExactTransactionResult } from "../systems/ucpath/read-exact-transaction.js";
/** The ONE `ucpath` driver surface every task in the store binds; a sibling task family EXTENDS it rather than minting a second declaration. */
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

/** The joined navigation surface; `read` has to accept BOTH families' observations because the kernel calls it with whichever observation the running contract declared. */
type UcpathNavigationDriver = SystemDriver<
  "ucpath",
  UcpathPersonOrgScreens | UcpathSmartHrScreens,
  UcpathPersonOrgStates | UcpathSmartHrStates,
  UcpathPersonOrgFields,
  UcpathPersonOrgObservations & UcpathSmartHrObservations & UcpathContactObservations & UcpathPayPathObservations & { "ucpath.hire.displayed-name": string }
>;

export type UcpathStoreDriver =
  & UcpathNavigationDriver
  & Pick<UcpathPersonOrgDriver, "searchPersonOrg" | "searchPersonMatch" | "readJobSummary">
  & UcpathSmartHrTerminationDriver
  & { readExactTransaction(input: UcpathExactTransactionInput): Promise<UcpathExactTransactionResult | Readonly<{ state: "unreadable" }>> }
  & UcpathEmergencyContactDriver
  & UcpathHireDriver
  & UcpathPayPathDriver;
