import type { Locator, Page } from "playwright";
import { deepFreeze } from "../../../../rules/validation/immutability.js";

export const UCPATH_WORKFORCE_JOB_SUMMARY_UI = deepFreeze({
  url: "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/ADMINISTER_WORKFORCE_(GBL).WF_JOB_SUMMARY.GBL",
  componentUrlMarker: "WF_JOB_SUMMARY",
  campusDiscoveryUrlMarker: "ucpathdiscovery",
  campusDiscoveryUcsdLink: (page: Page) => page.getByRole("link", { name: "University of California, San Diego" }),
  emplIdInput: (page: Page) => page.getByRole("textbox", { name: "Empl ID" }),
  searchButton: (page: Page) => page.getByRole("button", { name: "Search", exact: true }),
  noResults: (page: Page) => page.getByText("No matching values were found.", { exact: true }),
  resultRows: (page: Page) => page.locator("tr[id^=\"trPTS_CFG_CL_STD_RSL\"]"),
  resultDrillIn: (row: Locator) => row.getByRole("link", { name: /drill in/iu }).or(row).first(),
  resultEmplRecord: (row: Locator) => row.locator("span[id^=\"PTS_CFG_CL_RSLT_NUI_SRCH1$\"]"),
  resultJobCode: (row: Locator) => row.locator("span[id^=\"PTS_CFG_CL_RSLT_NUI_SRCH11$\"]"),
  resultPayrollStatus: (row: Locator) => row.locator("span[id^=\"PTS_CFG_CL_RSLT_NUI_SRCH13$\"]"),
  personName: (page: Page) => page.locator("#DERIVED_NAME_DISPLAY_NAME"),
  displayedEmplId: (page: Page) => page.locator("#PER_ORG_ASGN_VW_EMPLID"),
  actionHeader: (page: Page) => page.getByRole("columnheader", { name: "Action", exact: true }),
  historyRange: (page: Page) => page.getByText(/^\d+(?:-\d+)? of \d+$/u, { exact: true }),
  generalTab: (page: Page) => page.getByRole("tab", { name: "General", exact: true }).or(page.getByRole("link", { name: "General", exact: true })),
  workLocationTab: (page: Page) => page.getByRole("tab", { name: "Work Location" })
    .or(page.getByRole("link", { name: "Work Location", exact: true })).first(),
  jobInformationTab: (page: Page) => page.getByRole("tab", { name: "Job Information" })
    .or(page.getByRole("link", { name: "Job Information", exact: true })).first(),
  frozenLeftTableId: "tdgblWF_JOB_SUMM$0",
  frozenRightTableId: "tdgbrWF_JOB_SUMM$0",
});
