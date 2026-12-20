import { deepFreeze } from "../../../../rules/validation/immutability.js";

export const UCPATH_OATH_RECIPES = deepFreeze({
  path: "/psp/ucphrprd/EMPLOYEE/HRMS/c/SETUP_PROFILE_MANAGEMENT.JPM_PERSON_PROFILE.GBL",
  frame: "#ptifrmtgtframe",
  displayedEid: 'span[id^="JPM_PROFILE_EMPLID"]',
  displayedName: "span#PERSON_NAME_NAME_DISPLAY",
  add: '[id="DERIVED_JPM_JP_JPM_JP_ADD_CAT_ITM$41$$0"]',
  dateInput: 'input[id^="EFFDT"]',
  dates: 'span[id^="EFFDT"]',
  oathDateDisplay: 'span[id="EFFDT$0"].PSEDITBOX_DISPONLY',
  empty: "There are currently no Oath Signature Date",
  source: "legacy:src/systems/ucpath/selectors.ts@69e4ec6714d083c636ad0e71ca6307a7fc43c5a4",
});
