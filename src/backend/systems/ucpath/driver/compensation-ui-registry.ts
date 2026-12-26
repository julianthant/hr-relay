import type { FrameLocator } from "playwright";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { UCPATH_PAYPATH_UI } from "./paypath-ui-registry.js";

export const COMPENSATION_UI = deepFreeze({ ...UCPATH_PAYPATH_UI,
  body: (frame: FrameLocator) => frame.locator("body"),
  emplRecordInput: (frame: FrameLocator) => frame.getByRole("textbox", { name: "Empl Record" }),
  action: (frame: FrameLocator) => frame.getByRole("textbox", { name: /^Action:?$/iu }),
  actionReason: (frame: FrameLocator) => frame.getByRole("textbox", { name: /^Action Reason:?$/iu }),
  rate: (frame: FrameLocator) => frame.locator('tr[id^="trUC_E102_PP_ERN"]')
    .filter({ has: frame.locator('input[id^="UC_E102_PP_COMP_COMP_RATECD$"][value="UCHRLY"]') })
    .locator('input[id^="UC_E102_PP_COMP_COMPRATE$"]'),
});
