import type { Frame, Page } from "playwright";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import type { PanelRoot } from "./driver-controls.js";

const modal = ".modal-window-pe, .pe-modal-container";

export const peopleSelectors = deepFreeze({
  person: ".empName",
  grid: "#payRuleGrid",
  add: ".iconBtn[title='Add Row']",
  start: 'input[aria-label="Assignment Start Date"]',
  end: 'input[aria-label="Assignment End Date"]',
  save: '[id="com.kronos.wfc.ngui.peopleeditor.save"] button[aria-label="Save"]',
});

export const payRuleUi = deepFreeze({
  home: (page: Page) => new URL("/wfd/home", page.url()).href,
  peopleOption: (root: PanelRoot) => root.getByRole("option", { name: /^\s*People\s*$/iu })
    .or(root.getByRole("menuitem", { name: /^\s*People\s*$/iu })),
  peopleFrames: (page: Page) => page.frames().filter(frame => {
    const url = URL.parse(frame.url());
    return url !== null && url.origin === new URL(page.url()).origin && /\/managePeople(?:[/?#]|$)/iu.test(url.pathname);
  }),
  person: (root: Frame) => root.locator(`${peopleSelectors.person}:visible`),
  timekeeper: (root: Frame) => root.locator('.panel-heading[data-target="#TimekeeperPanelPlugin"]'),
  grid: (root: Frame) => root.locator(peopleSelectors.grid),
  column: (root: Frame) => root.locator("#payRuleGrid .renderer-grid-header").filter({ hasText: /^Pay Rule$/u }),
  add: (root: Frame, index: number) => root.locator(`#row${index}payRuleGrid ${peopleSelectors.add}`),
  editorCells: (root: Frame, index: number) => root.locator(`#row${index}payRuleGrid [role='gridcell']`),
  lookup: (root: Frame) => root.locator("[id^='innerListBoxdropdownlisteditorpayRuleGrid'] .pe-search-button"),
  search: (root: Frame) => root.locator(modal).getByRole("textbox"),
  result: (root: Frame, code: string) => root.locator(modal).locator(".jqx-grid").getByText(code, { exact: true }),
  confirm: (root: Frame) => root.locator(modal).getByRole("button", { name: /^OK$/iu }),
  calendarButton: (root: Frame) => root.locator("#datetimeeditorpayRuleGrideffectiveDate .jqx-icon-calendar"),
  calendar: (root: Frame) => root.locator(".jqx-calendar:visible"),
  dateInput: (root: Frame) => root.locator("#inputdatetimeeditorpayRuleGrideffectiveDate"),
  save: (root: Frame) => root.locator(peopleSelectors.save),
});
