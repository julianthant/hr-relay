import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { parseAppliedRangeLabel, parseTimecardDate, rangesAreSameDays } from "../../../../rules/kronos/separation-timecard.js";
import {
  NEW_KRONOS_SEARCH_GO_TO_BUTTON,
  NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION,
  NEW_KRONOS_TIMECARD_DISPLAYED_EID,
  NEW_KRONOS_TIMECARD_EMPLOYEE_ID,
  NEW_KRONOS_TIMECARD_PERIOD_LABEL,
  NEW_KRONOS_TIMECARD_PERIOD_TRIGGER,
  NEW_KRONOS_TIMECARD_RANGE_APPLY_BUTTON,
  NEW_KRONOS_TIMECARD_RANGE_END_FIELD,
  NEW_KRONOS_TIMECARD_RANGE_START_FIELD,
  NEW_KRONOS_TIMECARD_SELECT_RANGE_BUTTON,
} from "../../../../models/ui/new-kronos-timecard.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { NEW_KRONOS_TIMECARD_ROUTE } from "./ui-registry.js";
import type { KronosVisit } from "./driver-controls.js";
import { CONTROL_TIMEOUT_MS, NewKronosDriverError, resolveRecipe, exactlyOne, pollUntil } from "./driver-controls.js";
import { selectEmployeeInPanel, closeSearchPanel } from "./employee-panel.js";

const TIMECARD_NAVIGATION_TIMEOUT_MS = 45_000;
const RANGE_APPLY_TIMEOUT_MS = 45_000;
const RANGE_FIELD_SETTLE_TIMEOUT_MS = 8_000;
class NewKronosSubjectMismatchError extends NewKronosDriverError {
  override name = "NewKronosSubjectMismatchError";
  readonly code = "subject-mismatch";
}

const setRangeField = async (visit: KronosVisit, id: ElementId, value: string, label: string): Promise<void> => {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  const field = await exactlyOne(assertCurrent, clock, page, id);
  assertCurrent();
  await field.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", id);
  assertCurrent();
  const priorValue = await field.inputValue();
  assertCurrent();
  await field.press("ControlOrMeta+a", { timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("selected", id);
  assertCurrent();
  await field.pressSequentially(value, { delay: 60, timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("typed", id, value);
  const wanted = parseTimecardDate(value, `${label} date`);
  let lastObserved = "";
  assertCurrent();
  const settled = await pollUntil(clock, RANGE_FIELD_SETTLE_TIMEOUT_MS, async () => {
    assertCurrent();
    const raw = await field.inputValue();
    lastObserved = raw;
    const parsed = /^\d{1,2}\/\d{1,2}\/\d{4}$/u.test(raw.trim())
      ? parseTimecardDate(raw.trim(), `${label} readback`)
      : null;
    assertCurrent();
    return parsed !== null && parsed.getTime() === wanted.getTime() ? raw : null;
  });
  if (settled.value === null) {
    throw new NewKronosDriverError(
      `could not set the timecard ${label} date to ${value} — prior value `
      + `${JSON.stringify(priorValue.length === 0 ? "<empty>" : priorValue)}; the field last read `
      + `${JSON.stringify(lastObserved.length === 0 ? "<empty>" : lastObserved)} after `
      + `${String(RANGE_FIELD_SETTLE_TIMEOUT_MS)}ms; refusing to apply a wrong timecard window`,
    );
  }
  assertCurrent();
};

export const readPeriodLabel = async (visit: KronosVisit): Promise<string> => {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  const label = await exactlyOne(assertCurrent, clock, page, NEW_KRONOS_TIMECARD_PERIOD_LABEL);
  assertCurrent();
  const text = await label.textContent();
  if (text === null) {
    throw new NewKronosDriverError(
      "the timecard period label node carries no text — the active window cannot be read, "
      + "and an unreadable window is never an applied one",
    );
  }
  assertCurrent();
  return text.replace(/\s+/gu, " ").trim();
};

export type TimecardInput = Readonly<{ employeeId: string; rangeStart: string; rangeEnd: string }>;

async function openTimecard(visit: KronosVisit, input: TimecardInput) {
  const { assertCurrent, clock } = visit;
  assertCurrent();
  const { root } = await selectEmployeeInPanel(visit, input.employeeId);

  assertCurrent();
  const goTo = await exactlyOne(assertCurrent, clock, root, NEW_KRONOS_SEARCH_GO_TO_BUTTON);
  assertCurrent();
  if (!(await goTo.isEnabled())) {
    throw new NewKronosDriverError(
      `the Go To control is disabled for EID ${directIdentifierDisplay(input.employeeId)} — no employee is selected in the search `
      + "panel, so the timecard cannot be opened; this is a navigation failure, not an empty timecard",
    );
  }
  assertCurrent();
  await goTo.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_SEARCH_GO_TO_BUTTON);

  assertCurrent();
  const optionReady = await pollUntil(clock, CONTROL_TIMEOUT_MS, async () => {
    assertCurrent();
    const result = await resolveRecipe(root, NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION).count() === 1 ? true : null;
    assertCurrent();
    return result;
  });
  if (optionReady.value === null) {
    throw new NewKronosDriverError(
      `the Go To menu never rendered exactly one "Timecard" option within ${String(CONTROL_TIMEOUT_MS)}ms `
      + `for EID ${directIdentifierDisplay(input.employeeId)} — the timecard could not be opened`,
    );
  }
  assertCurrent();
  const option = await exactlyOne(assertCurrent, clock, root, NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION);
  assertCurrent();
  await option.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION);
}

async function waitForTimecard(visit: KronosVisit, input: TimecardInput) {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  const landed = await pollUntil(clock, TIMECARD_NAVIGATION_TIMEOUT_MS, async () => {
    assertCurrent();
    if (!page.url().includes(NEW_KRONOS_TIMECARD_ROUTE)) {
      assertCurrent();
      return null;
    }
    assertCurrent();
    const result = await resolveRecipe(page, NEW_KRONOS_TIMECARD_EMPLOYEE_ID).count() === 1 ? true : null;
    assertCurrent();
    return result;
  });
  if (landed.value === null) {
    assertCurrent();
    throw new NewKronosDriverError(
      `Go To -> Timecard did not reach ${NEW_KRONOS_TIMECARD_ROUTE} with an identifiable employee header `
      + `within ${String(TIMECARD_NAVIGATION_TIMEOUT_MS)}ms for EID ${directIdentifierDisplay(input.employeeId)} `
      + `(observed URL ${page.url()}) — refusing to read a page that is not a loaded timecard`,
    );
  }

  assertCurrent();
  await closeSearchPanel(visit);
}

export async function readSubject(visit: KronosVisit, input: TimecardInput) {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  const idNode = await exactlyOne(assertCurrent, clock, page, NEW_KRONOS_TIMECARD_EMPLOYEE_ID);
  assertCurrent();
  const observedEmployeeId = (await idNode.textContent())?.trim() ?? "";
  assertCurrent();
  if (observedEmployeeId.length === 0) {
    throw new NewKronosDriverError(
      `the timecard's ${NEW_KRONOS_TIMECARD_DISPLAYED_EID} observation is empty for expected EID `
      + `${directIdentifierDisplay(input.employeeId)} — the header did not render, so the subject cannot be proved`,
    );
  }
  if (observedEmployeeId !== input.employeeId) {
    throw new NewKronosSubjectMismatchError(
      `the open New Kronos timecard displays EID ${directIdentifierDisplay(observedEmployeeId)} `
      + `while the run expected EID ${directIdentifierDisplay(input.employeeId)}.`,
    );
  }

  const nameNode = page.locator("#combo_inptxt");
  assertCurrent();
  const nameCount = await nameNode.count();
  assertCurrent();
  const nameTitle = nameCount === 1 ? await nameNode.getAttribute("title") : null;
  const observedDisplayName = nameTitle === null ? "" : nameTitle.trim();
  if (observedDisplayName.length === 0) {
    throw new NewKronosDriverError(
      `the timecard does not display an employee name beside EID ${directIdentifierDisplay(observedEmployeeId)} — `
      + "refusing to report a subject whose name half could not be read",
    );
  }
  return { observedEmployeeId, observedDisplayName };
}

async function applyRange(visit: KronosVisit, input: TimecardInput) {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  const trigger = await exactlyOne(assertCurrent, clock, page, NEW_KRONOS_TIMECARD_PERIOD_TRIGGER);
  assertCurrent();
  await trigger.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_TIMECARD_PERIOD_TRIGGER);
  assertCurrent();
  const selectRange = await exactlyOne(assertCurrent, clock, page, NEW_KRONOS_TIMECARD_SELECT_RANGE_BUTTON);
  assertCurrent();
  await selectRange.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_TIMECARD_SELECT_RANGE_BUTTON);
  assertCurrent();
  await setRangeField(visit, NEW_KRONOS_TIMECARD_RANGE_START_FIELD, input.rangeStart, "start");
  assertCurrent();
  await setRangeField(visit, NEW_KRONOS_TIMECARD_RANGE_END_FIELD, input.rangeEnd, "end");
  assertCurrent();
  await setRangeField(visit, NEW_KRONOS_TIMECARD_RANGE_START_FIELD, input.rangeStart, "start (re-proof)");
  assertCurrent();
  const apply = await exactlyOne(assertCurrent, clock, page, NEW_KRONOS_TIMECARD_RANGE_APPLY_BUTTON);
  assertCurrent();
  await apply.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_TIMECARD_RANGE_APPLY_BUTTON);
}

async function confirmRange(visit: KronosVisit, input: TimecardInput) {
  const { assertCurrent, clock } = visit;
  const requested = {
    start: parseTimecardDate(input.rangeStart, "requested range start"),
    end: parseTimecardDate(input.rangeEnd, "requested range end"),
  };
  assertCurrent();
  const applied = await pollUntil(clock, RANGE_APPLY_TIMEOUT_MS, async () => {
    assertCurrent();
    const label = await readPeriodLabel(visit);
    const parsed = parseAppliedRangeLabel(label);
    assertCurrent();
    return parsed !== null && rangesAreSameDays(parsed, requested) ? { label, parsed } : null;
  });
  if (applied.value === null) {
    assertCurrent();
    const label = await readPeriodLabel(visit);
    throw new NewKronosDriverError(
      `the timecard period label reads ${JSON.stringify(label)} after applying `
      + `${input.rangeStart} - ${input.rangeEnd} — the requested window is not the one displayed, `
      + "so the grid would be read on the wrong period",
    );
  }
  return { requested, applied: applied.value };
}

export async function visitTimecard(visit: KronosVisit, input: TimecardInput) {
  await openTimecard(visit, input);
  await waitForTimecard(visit, input);
  const subject = await readSubject(visit, input);
  await applyRange(visit, input);
  return { ...subject, ...await confirmRange(visit, input) };
}
