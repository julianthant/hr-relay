import type { Page } from "playwright";
import { deepFreeze } from "../../../../rules/validation/immutability.js";

const fields = {
  template: "Select Template", effectiveDate: "Effective Date", emplId: "Empl ID",
  firstName: "Legal First Name", lastName: "Legal Last Name", middleName: "Legal Middle Name",
  preferredFirstName: "First Name", preferredLastName: "Last Name", preferredMiddleName: "Middle Name",
  dob: "Date of Birth", ssn: "National ID", address: "Address Line 1", addressLine2: "Address Line 2", city: "City", state: "State", postalCode: "Postal Code",
  profileId: "Tracker Profile ID", positionNumber: "Position Number", employeeClassification: "Employee Classification",
  compRateCode: "Comp Rate Code", rate: "Compensation Rate", frequency: "Compensation Frequency", expectedJobEndDate: "Expected Job End Date",
} as const;
export const UCPATH_HIRE_UI = deepFreeze({
  wizardUrl: "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/ADMINISTER_WORKFORCE_(GBL).HR_TBH_JOB.GBL",
  searchUrl: "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/UC_EXTENSIONS.UC_SS_TBH.GBL",
  field: (page: Page, key: keyof typeof fields) => key === "emplId" ? page.locator("#HR_TBH_WRK_EMPLID_PROMPT2") : page.getByRole("textbox", { name: fields[key], exact: true }),
  tab: (page: Page, name: "Personal Data" | "Job Data" | "Earns Dist" | "Employee Experience") => page.getByRole("tab", { name, exact: true }),
  reason: (page: Page) => page.getByLabel("Reason Code", { exact: true }),
  createDraft: (page: Page) => page.getByRole("button", { name: "Create Transaction", exact: true }),
  continue: (page: Page) => page.getByRole("button", { name: "Continue", exact: true }),
  save: (page: Page) => page.getByRole("button", { name: "Save and Submit", exact: true }),
  resolvedName: (page: Page) => page.locator("#PERSON_NAME_NAME_DISPLAY"),
  transactionId: (page: Page) => page.locator("#UC_SS_TRANSACT_UC_TRANSACT_ID"),
  status: (page: Page) => page.locator("#UC_SS_TRANSACT_APPR_STATUS"),
  comments: (page: Page) => page.locator("#HR_TBH_WRK_DESCRLONG_NOTES"),
  initiatorComments: (page: Page) => page.locator("#UC_SS_TRANSACT_COMMENTS"),
  phoneType: (page: Page) => page.locator('[id="HR_TBH_G_SCR_WK_TBH_G_LG_DD1$6"]'),
  phone: (page: Page) => page.locator('[id="HR_TBH_G_SCR_WK_TBH_G_SH_EDIT2$6"]'),
  phonePreferred: (page: Page) => page.locator('[id="HR_TBH_G_SCR_WK_TBH_G_CHK3$6"]'),
  emailType: (page: Page) => page.locator('[id="HR_TBH_G_SCR_WK_TBH_G_LG_DD1$7"]'),
  email: (page: Page) => page.locator('[id="HR_TBH_G_SCR_WK_TBH_G_LG_EDIT2$7"]'),
  confirmExistingPerson: (page: Page) => page.locator('[id="#ICOK"]'),
  submitError: (page: Page) => page.locator(".PSERROR, #ALERTMSG, .ps_alert-error"),
  personMatch: (page: Page) => page.getByText("Person Match Found", { exact: true }),
  selectAction: (page: Page) => page.getByText("Select an Action", { exact: true }),
  personConfirmation: (page: Page) => page.getByText(/^Person ID \d{8} already exists in the system\b/u),
  searchFilters: (page: Page) => ["UC_TRANSACT_ID", "ACTION", "APPR_STATUS", "BUSINESS_UNIT"].map(field => page.locator(`#UC_SS_TBH_DVW_${field}`)),
  searchEid: (page: Page) => page.locator("#UC_SS_TBH_DVW_EMPLID"),
  clearSearch: (page: Page) => page.getByRole("button", { name: "Clear", exact: true }),
  nameOperator: (page: Page) => page.locator('[id="UC_SS_TBH_DVW_NAME$op"]'),
  caseSensitive: (page: Page) => page.getByRole("checkbox", { name: "Case Sensitive", exact: true }),
  searchName: (page: Page) => page.locator("#UC_SS_TBH_DVW_NAME"),
  search: (page: Page) => page.locator("#PTS_CFG_CL_WRK_PTS_SRCH_BTN"),
  rows: (page: Page) => page.locator('tr[id^="trPTS_CFG_CL_STD_RSL"]'),
  empty: (page: Page) => page.getByText(/No matching values were found/iu),
  counter: (page: Page) => page.getByText(/^\d+-\d+ of \d+$/u, { exact: true }),
  viewAll: (page: Page) => page.getByRole("link", { name: "View All", exact: true }),
  back: (page: Page) => page.locator('[id="#ICList"]'),
  rowId: (page: Page, index: number) => page.locator(`[id="PTS_CFG_CL_RSLT_NUI_SRCH0$11$$${String(index)}"]`),
  rowName: (page: Page, index: number) => page.locator(`[id="PTS_CFG_CL_RSLT_NUI_SRCH2$13$$${String(index)}"]`),
  rowDrill: (page: Page, index: number) => page.locator(`[id="PTS_CFG_CL_RSLT_PTS_DRILLIN$40$$${String(index)}"]`),
  detailName: (page: Page) => page.locator('[id="NAME$span$0"]'),
  detailAction: (page: Page) => page.locator('[id="UC_SS_TBH_VW_ACTION$0"]'),
  detailStartDate: (page: Page) => page.locator('[id="UC_SS_TBH_VW_START_DT$0"]'),
  routing: (page: Page) => page.getByText(/^Transaction:\s*T\d+/u),
});

export async function requireSearchCriteria(page: Page, eid: string, name: string) {
  for (const filter of UCPATH_HIRE_UI.searchFilters(page)) {
    if ((await filter.inputValue()).trim() !== "") throw new Error("ucpath-hire-search-filter-not-cleared");
  }
  if (await UCPATH_HIRE_UI.searchEid(page).inputValue() !== eid || await UCPATH_HIRE_UI.searchName(page).inputValue() !== name) {
    throw new Error("ucpath-hire-search-filter-not-cleared");
  }
  if (await UCPATH_HIRE_UI.caseSensitive(page).isChecked()) throw new Error("ucpath-hire-search-operator-refused");
}
