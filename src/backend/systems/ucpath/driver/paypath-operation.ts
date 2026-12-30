import { pacificCalendarDay } from "../../../../rules/time/separation-calendar.js";
import { readHireHistory } from "./work-study-history.js";
import type { FrameLocator, Locator, Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  UCPATH_PAYPATH_POSITION_READY, UCPATH_PAYPATH_WORK_STUDY_STAGED, UcpathPayPathReadSchema, UcpathPayPathRefusedError, UcpathPayPathStagedSchema,
  UcpathPayPathStagedValuesSchema, UcpathPayPathSubmitRefusedError, type UcpathPayPathDriver, type UcpathPayPathRefusalCode, type UcpathPayPathStagedValues, type UcpathPayPathWorkStudyTarget,
} from "../../../../models/ui/ucpath-paypath.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { UCPATH_PAYPATH_UI as ui } from "./paypath-ui-registry.js";
import { waitForUcpathContentFrameDocument } from "./registry-locators.js";

const BOUND_MS = 30_000;
const SETTLE_MS = 10_000;

function payPathControls(assertCurrent: () => void, page: Page) {
  const shown = async (locator: Locator) => {
    assertCurrent();
    await locator.waitFor({ state: "visible", timeout: BOUND_MS });
    assertCurrent();
  };
  const shownWithin = async (locator: Locator, timeout: number) => {
    assertCurrent();
    const visible = await locator.waitFor({ state: "visible", timeout }).then(() => true, () => false);
    assertCurrent();
    return visible;
  };
  const click = async (locator: Locator, targetId: string) => {
    await shown(locator);
    await locator.click({ timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("clicked", targetId);
  };
  const textOf = async (locator: Locator) => {
    await shown(locator);
    const text = await locator.innerText({ timeout: BOUND_MS });
    assertCurrent();
    return text.trim();
  };
  const valueOf = async (locator: Locator) => {
    await shown(locator);
    if (await locator.count() !== 1) throw new UcpathPayPathRefusedError("unexpected-page-state");
    const value = await locator.inputValue({ timeout: BOUND_MS });
    assertCurrent();
    return value;
  };
  const reached = async <T>(code: UcpathPayPathRefusalCode, stage: () => Promise<T>): Promise<T> => {
    try {
      return await stage();
    } catch (cause) {
      assertCurrent();
      if (cause instanceof UcpathPayPathRefusedError) throw cause;
      throw new UcpathPayPathRefusedError(code, undefined, { cause });
    }
  };
  const alertShown = async () => new UcpathPayPathRefusedError("paypath-alert-shown",
    await reached("paypath-alert-shown", () => textOf(ui.alertText(page))));
  return { assertCurrent, page, shown, shownWithin, click, textOf, valueOf, reached, alertShown };
}

type Controls = ReturnType<typeof payPathControls>;

function payPathFields({ page, assertCurrent, alertShown, shown, click, valueOf }: Controls) {
  const settle = async (frame: FrameLocator) => {
    try {
      await ui.busy(frame).waitFor({ state: "hidden", timeout: BOUND_MS });
      assertCurrent();
      await page.waitForLoadState("networkidle", { timeout: SETTLE_MS });
    } catch (cause) {
      assertCurrent();
      throw new UcpathPayPathRefusedError("unexpected-page-state", undefined, { cause });
    }
    assertCurrent();
    if (await ui.alertOk(page).isVisible()) throw await alertShown();
  };
  const fillField = async (frame: FrameLocator, locator: Locator, value: string, targetId: string) => {
    await shown(locator);
    if (await locator.count() !== 1) throw new UcpathPayPathRefusedError("unexpected-page-state");
    await locator.fill(value, { timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("typed", targetId, value);
    await locator.press("Tab", { timeout: BOUND_MS });
    assertCurrent();
    await settle(frame);
  };
  const openTab = async (frame: FrameLocator, tab: Locator, targetId: string) => {
    await click(tab, targetId);
    await settle(frame);
  };
  const assertPosition = async (frame: FrameLocator, expected: string) => {
    if ((await valueOf(ui.positionNumber(frame))).trim() !== expected) {
      throw new UcpathPayPathRefusedError("paypath-position-mismatch");
    }
  };
  const readStagedValues = async (frame: FrameLocator, positionNumber: string) => {
    await openTab(frame, ui.positionDataTab(frame), "ucpath.paypath.position-data-tab");
    await assertPosition(frame, positionNumber);
    const effectiveDate = await valueOf(ui.effectiveDate(frame));
    const positionChangeReason = await valueOf(ui.positionChangeReason(frame));
    const positionPool = await valueOf(ui.positionPool(frame));
    await openTab(frame, ui.jobDataTab(frame), "ucpath.paypath.job-data-tab");
    const jobDataComments = await valueOf(ui.jobDataComments(frame));
    await openTab(frame, ui.additionalPayDataTab(frame), "ucpath.paypath.additional-pay-data-tab");
    const initiatorComments = await valueOf(ui.initiatorComments(frame));
    recordBrowserAction("read", "ucpath.paypath.staged-values");
    return UcpathPayPathStagedValuesSchema.parse({ effectiveDate, positionChangeReason, positionPool, jobDataComments, initiatorComments });
  };
  return { fillField, openTab, assertPosition, readStagedValues };
}

const keepsTarget = (values: UcpathPayPathStagedValues, input: UcpathPayPathWorkStudyTarget) =>
  values.effectiveDate === input.effectiveDate && values.positionChangeReason === input.positionChangeReason && values.positionPool === input.positionPool
  && values.jobDataComments === input.comments && values.initiatorComments === input.comments;
function payPathHeader({ assertCurrent, reached, textOf, shown }: Controls) {
  const headerName = async (frame: FrameLocator) => {
    const name = ui.nameDisplay(frame);
    assertCurrent();
    const count = await name.count();
    assertCurrent();
    if (count !== 1) throw new UcpathPayPathRefusedError("paypath-identity-unreadable");
    const text = await reached("paypath-identity-unreadable", () => textOf(name));
    if (text === "") throw new UcpathPayPathRefusedError("paypath-identity-unreadable");
    return text;
  };
  const labelledField = async (label: Locator) => {
    await shown(label);
    const kind = await label.evaluate((node): "input" | "text" | "none" => {
      const id = node.getAttribute("for");
      const field = id === null ? null : node.ownerDocument.getElementById(id);
      if (field === null) return "none";
      if (["INPUT", "SELECT", "TEXTAREA"].includes(field.tagName)) return "input";
      return field.textContent.trim() === "" ? "none" : "text";
    }, undefined, { timeout: BOUND_MS });
    assertCurrent();
    return kind;
  };
  return { headerName, labelledField };
}

const stagedKey = (input: UcpathPayPathWorkStudyTarget) =>
  JSON.stringify([input.emplRecord, input.verifiedOn, input.originalDate, input.emplId, input.expectedName, input.positionNumber,
    input.effectiveDate, input.positionChangeReason, input.positionPool, input.comments]);

async function openRecord(controls: Controls, emplId: UcpathPayPathWorkStudyTarget["emplId"]) {
  const { assertCurrent, page, reached, click, shown, shownWithin, alertShown, textOf } = controls;
  const { headerName, labelledField } = payPathHeader(controls);
  const frame = ui.frame(page);
  await reached("paypath-hr-tasks-not-shown", async () => {
    assertCurrent();
    await page.goto(ui.hrTasksUrl, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("opened", "ucpath.paypath.hr-tasks");
    await click(ui.payPathCategory(page), "ucpath.paypath.category");
    await shown(ui.payPathActions(page));
    await waitForUcpathContentFrameDocument(assertCurrent, page, BOUND_MS);
  });
  await reached("paypath-search-not-shown", async () => {
    const emplIdInput = ui.emplIdInput(frame);
    await click(ui.payPathActions(page), "ucpath.paypath.actions");
    if (!await shownWithin(emplIdInput, SETTLE_MS)) await click(ui.payPathActions(page), "ucpath.paypath.actions");
    await shown(emplIdInput);
    await emplIdInput.fill(emplId, { timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("typed", "ucpath.paypath.empl-id", emplId);
    await click(ui.searchButton(frame), "ucpath.paypath.search");
  });

  return reached("unexpected-page-state", async () => {
    const alertOk = ui.alertOk(page), noResults = ui.noResults(frame), rows = ui.resultRows(frame), record = ui.jobDataTab(frame);
    assertCurrent();
    await Promise.any([alertOk, noResults, rows.first(), record].map(locator => locator.waitFor({ state: "visible", timeout: BOUND_MS })));
    assertCurrent();
    if (await alertOk.isVisible()) throw await alertShown();
    if (await noResults.isVisible()) throw new UcpathPayPathRefusedError("employee-not-found");
    if (await rows.count() > 0) throw new UcpathPayPathRefusedError("paypath-multiple-records");
    assertCurrent();
    if (!await record.isVisible()) throw new UcpathPayPathRefusedError("unexpected-page-state");

    const displayedName = await headerName(frame);
    const header = EidSchema.safeParse(await textOf(ui.emplIdDisplay(frame)));
    if (!header.success || header.data !== emplId) throw new UcpathPayPathRefusedError("subject-mismatch");
    const effectiveDate = await labelledField(ui.effectiveDateLabel(frame));
    const positionChangeReason = await labelledField(ui.positionChangeReasonLabel(frame));
    if (effectiveDate === "text" && positionChangeReason === "text") throw new UcpathPayPathRefusedError("paypath-position-already-dated");
    return { frame, displayedName, emplId: header.data };
  });
}

async function assertAssignment(controls: Controls, target: UcpathPayPathWorkStudyTarget, clock: Clock) {
  const frame = ui.frame(controls.page);
  if (await controls.textOf(ui.emplIdDisplay(frame)) !== target.emplId || await payPathHeader(controls).headerName(frame) !== target.expectedName) {
    throw new UcpathPayPathRefusedError("subject-mismatch");
  }
  const emplRecord = await controls.textOf(ui.emplRecordDisplay(frame));
  if (!target.emplRecord || emplRecord !== target.emplRecord) {
    throw new UcpathPayPathRefusedError("paypath-position-mismatch");
  }
  if (target.verifiedOn !== undefined && target.verifiedOn !== pacificCalendarDay(clock.now().toISOString())) {
    throw new UcpathPayPathRefusedError("unexpected-page-state");
  }
  return emplRecord;
}

function dateReader(controls: Controls, clock: Clock, clear: () => void): UcpathPayPathDriver["checkWorkStudyDate"] {
  return async input => {
    clear();
    const { frame } = await openRecord(controls, input.emplId);
    const fields = payPathFields(controls);
    await assertAssignment(controls, input, clock);
    await fields.assertPosition(frame, input.positionNumber);
    if (await ui.alertOk(controls.page).isVisible()) throw new UcpathPayPathRefusedError("unexpected-page-state");
    controls.assertCurrent();
    let alert: string | undefined;
    try {
      await fields.fillField(frame, ui.effectiveDate(frame), input.effectiveDate, "ucpath.paypath.effective-date");
    } catch (error) {
      controls.assertCurrent();
      if (!(error instanceof UcpathPayPathRefusedError) || error.code !== "paypath-alert-shown" || !error.alertText) throw error;
      alert = error.alertText;
    }
    const emplRecord = await assertAssignment(controls, input, clock);
    await fields.assertPosition(frame, input.positionNumber);
    if (alert !== undefined) {
      const historyDate = /position['’]s first effective date\.?$/iu.test(alert)
        ? await readHireHistory(controls.assertCurrent, controls.page, input) : undefined;
      return { emplRecord, observedAt: clock.now().toISOString(), alert, ...(historyDate === undefined ? {} : { historyDate }) };
    }
    if (await controls.valueOf(ui.effectiveDate(frame)) !== input.effectiveDate) throw new UcpathPayPathRefusedError("staged-value-mismatch");
    return { emplRecord, observedAt: clock.now().toISOString() };
  };
}

async function saveControl({ shown }: Controls, frame: FrameLocator) {
  const save = ui.saveAndSubmit(frame);
  await shown(save);
  if (await save.count() !== 1 || !await save.isEnabled()) throw new UcpathPayPathRefusedError("unexpected-page-state");
  return save;
}

function submitPayPath(clock: Clock, controls: Controls, fields: ReturnType<typeof payPathFields>, consume: (input: UcpathPayPathWorkStudyTarget) => void):
  UcpathPayPathDriver["submitPayPathWorkStudy"] {
  const { page, assertCurrent, textOf, reached, shown } = controls;
  const { readStagedValues, assertPosition } = fields;
  return async (input, capability) => {
    assertMintedMutationCapability(capability);
    assertCurrent();
    consume(input);
    if (input.originalDate !== undefined) throw new UcpathPayPathRefusedError("unexpected-page-state");
    const frame = ui.frame(page);
    const header = EidSchema.safeParse(await textOf(ui.emplIdDisplay(frame)));
    if (!header.success || header.data !== input.emplId) throw new UcpathPayPathRefusedError("subject-mismatch");
    if (!keepsTarget(await readStagedValues(frame, input.positionNumber), input)) throw new UcpathPayPathRefusedError("staged-value-mismatch");
    const save = await saveControl(controls, frame);
    await shown(save);
    await reached("paypath-position-mismatch", () => assertPosition(frame, input.positionNumber));
    await assertAssignment(controls, input, clock);
    await clickWithMutationCapability(capability, save, BOUND_MS);
    assertCurrent();
    recordBrowserAction("clicked", "ucpath.paypath.save-and-submit");
    const outcome = await Promise.any([
      ui.alertOk(page).waitFor({ state: "visible", timeout: BOUND_MS }).then(() => "alert" as const),
      save.waitFor({ state: "detached", timeout: BOUND_MS }).then(() => "left-staged-page" as const),
    ]).catch(() => "unseen" as const);
    assertCurrent();
    if (outcome === "alert") throw new UcpathPayPathSubmitRefusedError(await textOf(ui.alertText(page)));
    if (outcome === "unseen") throw new Error("paypath-submit-outcome-unseen");
    await ui.busy(frame).waitFor({ state: "hidden", timeout: BOUND_MS });
    assertCurrent();
  };
}

function positionReader(controls: Controls, clock: Clock, clear: () => void): UcpathPayPathDriver["readPayPathPosition"] {
  const { reached, valueOf } = controls;
  return async input => {
    clear();
    const { frame, displayedName } = await openRecord(controls, input.emplId);
    const position = await reached("unexpected-page-state", async () => ({
      effectiveDate: await valueOf(ui.effectiveDate(frame)),
      positionChangeReason: await valueOf(ui.positionChangeReason(frame)),
      positionPool: await valueOf(ui.positionPool(frame)),
      positionNumber: await valueOf(ui.positionNumber(frame)),
    }));
    recordBrowserAction("read", "ucpath.paypath.position-data");
    return UcpathPayPathReadSchema.parse({
      pageStateId: UCPATH_PAYPATH_POSITION_READY, emplId: input.emplId, displayedName, position, observedAt: clock.now().toISOString(),
    });
  };
}

export function createUcpathPayPathOperations(assertCurrent: () => void, page: Page, clock: Clock): UcpathPayPathDriver {
  let staged: string | undefined;
  const controls = payPathControls(assertCurrent, page);
  const fields = payPathFields(controls);
  const { fillField, openTab, assertPosition, readStagedValues } = fields;
  return {
    checkWorkStudyDate: dateReader(controls, clock, () => { staged = undefined; }),
    readPayPathPosition: positionReader(controls, clock, () => { staged = undefined; }),
    async stagePayPathWorkStudy(input) {
      staged = undefined;
      if (!input.verifiedOn) throw new UcpathPayPathRefusedError("unexpected-page-state");
      const { frame, displayedName, emplId } = await openRecord(controls, input.emplId);
      await assertAssignment(controls, input, clock);
      await assertPosition(frame, input.positionNumber);
      await fillField(frame, ui.effectiveDate(frame), input.effectiveDate, "ucpath.paypath.effective-date");
      await fillField(frame, ui.positionChangeReason(frame), input.positionChangeReason, "ucpath.paypath.position-change-reason");
      await fillField(frame, ui.positionPool(frame), input.positionPool, "ucpath.paypath.position-pool");
      await openTab(frame, ui.jobDataTab(frame), "ucpath.paypath.job-data-tab");
      await fillField(frame, ui.jobDataComments(frame), input.comments, "ucpath.paypath.job-data-comments");
      await openTab(frame, ui.additionalPayDataTab(frame), "ucpath.paypath.additional-pay-data-tab");
      await fillField(frame, ui.initiatorComments(frame), input.comments, "ucpath.paypath.initiator-comments");
      const values = await readStagedValues(frame, input.positionNumber);
      await assertAssignment(controls, input, clock);
      await saveControl(controls, frame);
      const result = UcpathPayPathStagedSchema.parse({
        pageStateId: UCPATH_PAYPATH_WORK_STUDY_STAGED, emplId, displayedName, values, observedAt: clock.now().toISOString(),
      });
      staged = stagedKey(input);
      return result;
    },

    async readPayPathSubject() {
      return payPathHeader(controls).headerName(ui.frame(page));
    },

    submitPayPathWorkStudy: submitPayPath(clock, controls, fields, input => {
      if (staged === undefined || staged !== stagedKey(input)) throw new UcpathPayPathRefusedError("unexpected-page-state");
      staged = undefined;
    }),
  };
}
