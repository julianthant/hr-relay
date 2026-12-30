import type { FrameLocator, Page } from "playwright";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { UCPATH_UI_REGISTRY } from "./ui-registry.js";

const headerField = (frame: FrameLocator, field: string) => frame.locator(`[id*="${field}"]:not([id^="win0div"]):not(input):not(select):not(label):visible`);

export const UCPATH_PAYPATH_UI = deepFreeze({
  hrTasksUrl: "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/NUI_FRAMEWORK.PT_AGSTARTPAGE_NUI.GBL?CONTEXTIDPARAMS=TEMPLATE_ID%3aPTPPNAVCOL&scname=ADMN_UC_ADMIN_LOC_HIRE_NAVCOLL&PanelCollapsible=Y&PTPPB_GROUPLET_ID=UC_HIRE_TASKS_TILE_FL&CRefName=UC_HIRE_TASKS_TILE_FL&AJAXTRANSFER=Y",
  frame: (page: Page): FrameLocator => page.frameLocator(UCPATH_UI_REGISTRY.root.selector),
  payPathCategory: (page: Page) => page.getByRole("link", { name: /^PayPath\/Additional Pay .*select to expand or collapse/u }),
  payPathActions: (page: Page) => page.getByRole("link", { name: "PayPath Actions", exact: true }),
  emplIdInput: (frame: FrameLocator) => frame.locator("#UC_E102_PP_SRCH_EMPLID"),
  searchButton: (frame: FrameLocator) => frame.locator("#PTS_CFG_CL_WRK_PTS_SRCH_BTN"),
  resultRows: (frame: FrameLocator) => frame.locator('tr[id^="trPTS_CFG_CL_STD_RSL"]'),
  noResults: (frame: FrameLocator) => frame.getByText(/No matching values were found/iu),
  alertOk: (page: Page) => page.getByRole("button", { name: "OK", exact: true }),
  alertText: (page: Page) => page.locator("#alertmsg, .PSALERTMSG, #ALERTMSG"),
  nameDisplay: (frame: FrameLocator) => headerField(frame, "NAME_DISPLAY"),
  emplRecordDisplay: (frame: FrameLocator) => headerField(frame, "EMPL_RCD"),
  emplIdDisplay: (frame: FrameLocator) => headerField(frame, "EMPLID"),
  effectiveDateLabel: (frame: FrameLocator) => frame.getByText("Effective Date:", { exact: true }),
  positionChangeReasonLabel: (frame: FrameLocator) => frame.getByText("Position Change Reason:", { exact: true }),
  effectiveDate: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Effective Date:" }),
  positionChangeReason: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Position Change Reason:" }),
  positionPool: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Position Pool:" }),
  positionNumber: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Position Number:" }),
  positionDataTab: (frame: FrameLocator) => frame.getByRole("link", { name: "Position Data", exact: true }).first(),
  jobDataTab: (frame: FrameLocator) => frame.getByRole("link", { name: "Job Data", exact: true }),
  jobDataComments: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Comments", exact: true }),
  additionalPayDataTab: (frame: FrameLocator) => frame.getByRole("link", { name: "Additional Pay Data", exact: true }),
  initiatorComments: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Initiator's Comments", exact: true }),
  saveAndSubmit: (frame: FrameLocator) => frame.locator('[id="UC_E102_PP_WRK_SUBMIT_BTN"]'),
  busy: (frame: FrameLocator) => frame.locator("#WAIT_win0"),
});
