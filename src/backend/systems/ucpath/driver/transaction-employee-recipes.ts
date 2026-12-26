import { deepFreeze } from "../../../../rules/validation/immutability.js";

export const TRANSACTION_EMPLOYEE_RECIPES = deepFreeze({
  status: "pending-live-verification",
  source: { release: "69e4ec6714d083c636ad0e71ca6307a7fc43c5a4", path: "legacy:src/systems/ucpath/selectors.ts" },
  processing: "#processing, #WAIT_win0, .ps_box-processing, [id*='PROCESSING']",
  search: "#UC_SS_TBH_DVW_UC_TRANSACT_ID",
  searchButton: "#PTS_CFG_CL_WRK_PTS_SRCH_BTN",
  resultRows: 'tr[id^="trPTS_CFG_CL_STD_RSL"]',
  receipt: "#UC_SS_TRANSACT_UC_TRANSACT_ID",
  approval: "#UC_SS_TRANSACT_APPR_STATUS",
  hireNames: 'a[id^="NAME$"]:not([id*="$span$"])',
});
