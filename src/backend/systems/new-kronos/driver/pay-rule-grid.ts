import { z } from "zod";
import type { ElementHandle, Frame } from "playwright";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { PAY_RULE_EFFECTIVE_DATE, PayRuleReadSchema } from "../../../../models/ui/new-kronos-pay-rule.js";
import { CONTROL_TIMEOUT_MS, NewKronosDriverError, pollUntil, type KronosVisit } from "./driver-controls.js";
import { peopleSelectors, payRuleUi as ui } from "./pay-rule-ui-registry.js";

const employeeIdPattern = /(?<!\d)\d{8}(?!\d)/gu;

export function displayedEmployeeId(title: string | null, text: string) {
  const ids = new Set(`${title ?? ""} ${text}`.match(employeeIdPattern));
  if (ids.size !== 1) throw new NewKronosDriverError("People must display exactly one employee ID");
  return EidSchema.parse([...ids][0]);
}

export async function peopleEmployee(visit: KronosVisit, root: Frame) {
  visit.assertCurrent();
  const header = await ui.person(root).evaluate(element => ({ title: element.getAttribute("title"), text: element.textContent ?? "" }),
    undefined, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  return displayedEmployeeId(header.title, header.text);
}

const gridSchema = z.strictObject({
  settled: z.literal(true),
  count: z.string().regex(/^[1-9]\d*$/u),
  headings: z.tuple([z.string(), z.string(), z.literal("Pay Rule"), z.literal("Effective Date")]),
  rows: z.array(z.strictObject({ id: z.string(), insertion: z.boolean().optional(), cells: z.tuple([z.string(), z.string(), z.string(), z.string()]) })).min(1),
});

export function gridDate(value: string) {
  const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (!parts?.[1] || !parts[2] || !parts[3]) throw new NewKronosDriverError("Effective date is missing or invalid");
  return z.iso.date().parse(`${parts[3]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`);
}

export function readGridRows(value: unknown) {
  const { rows, count } = gridSchema.parse(value);
  if (Number(count) !== rows.length) throw new NewKronosDriverError("Incomplete People pay rule grid");
  const result = rows.flatMap(({ id, cells, insertion }, index) => {
    if (id !== `row${String(index)}payRuleGrid`) throw new NewKronosDriverError("Unproved pay rule row order");
    const code = cells[2].trim(), date = cells[3].trim();
    if (!code && !date && insertion && index === rows.length - 1) return [];
    if (!code) throw new NewKronosDriverError("Missing pay rule code");
    return [{ code, effectiveDate: gridDate(date) }];
  });
  if (result.length === rows.length && !result.some(row => row.effectiveDate === PAY_RULE_EFFECTIVE_DATE)) {
    throw new NewKronosDriverError("The People grid has no confirmed insertion row");
  }
  return PayRuleReadSchema.shape.rows.parse(result);
}

function observePeopleGrid(table: Element, { watch, selectors }: { watch: boolean; selectors: typeof peopleSelectors }) {
  const grid = {
    assignmentDate(selector: string) {
      const inputs = table.ownerDocument.querySelectorAll<HTMLInputElement>(selector);
      const input = inputs[0];
      return inputs.length === 1 && input?.checkVisibility({ visibilityProperty: true }) ? input.value.trim() : null;
    },
    insertion(row: Element) {
      const controls = row.querySelectorAll(selectors.add);
      const add = controls[0];
      return controls.length === 1 && !!add && add.checkVisibility({ visibilityProperty: true })
        && !add.matches(":disabled") && !add.closest('[aria-disabled="true"]');
    },
    texts(scope: Element, selector: string) {
      return Array.from(scope.querySelectorAll(selector), cell => cell.textContent?.trim() ?? "");
    },
    snapshot() {
      const settled = table.getAttribute("aria-busy") === "false" && !table.closest('[aria-busy="true"]') && !table.querySelector('[aria-busy="true"]');
      const assignment = { start: grid.assignmentDate(selectors.start), end: grid.assignmentDate(selectors.end) };
      return { assignment, grid: { settled, count: table.getAttribute("aria-rowcount"), headings: grid.texts(table, "[role='columnheader']"),
        rows: Array.from(table.querySelectorAll("[id^='row'][id$='payRuleGrid']"), row => ({
          id: row.id, insertion: grid.insertion(row), cells: grid.texts(row, "[role='gridcell']"),
        })) } };
    },
  };
  const observation = grid.snapshot();
  if (!watch) return { observation };
  const approved = JSON.stringify(observation);
  return { observation, table, unchanged() { return JSON.stringify(grid.snapshot()) === approved; } };
}

type PeopleSave = { button: Element; emplId: string; selectors: typeof peopleSelectors; idPattern: RegExp };

function guardPeopleSave(state: ReturnType<typeof observePeopleGrid>, save: PeopleSave) {
  const { button, emplId, selectors, idPattern } = save;
  const doc = button.ownerDocument;
  if (!doc.defaultView || !state.table || state.table.ownerDocument !== doc || !state.unchanged) throw new Error("Save has no People grid observation in its document");
  const table = state.table, unchanged = state.unchanged;
  const controller = new AbortController();
  let phase: "pending" | "armed" | "pressed" | "spent" = "pending";
  const guard = {
    provesPerson() {
      const [person, duplicate] = Array.from(doc.querySelectorAll(selectors.person)).filter(candidate =>
        getComputedStyle(candidate).display === "contents" || candidate.checkVisibility({ visibilityProperty: true }));
      if (!person || duplicate) return false;
      const { width, height } = person.getBoundingClientRect();
      const ids = new Set(`${person.getAttribute("title") ?? ""} ${person.textContent ?? ""}`.match(idPattern));
      return width > 0 && height > 0 && ids.size === 1 && ids.has(emplId);
    },
    unique(selector: string, element: Element) {
      const matches = doc.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === element;
    },
    provesSaveButton() { return guard.unique(selectors.save, button) && !button.matches(":disabled") && !button.closest('[aria-disabled="true"]'); },
    checkGesture(event: Event) {
      let allow = false;
      try {
        const expectedPhase = event.type === "pointerdown" ? "armed" : "pressed";
        allow = phase === expectedPhase && event.isTrusted && event instanceof MouseEvent
          && button.isConnected && event.composedPath().includes(button)
          && button.contains(doc.elementFromPoint(event.clientX, event.clientY))
          && guard.provesSaveButton() && guard.unique(selectors.grid, table) && guard.provesPerson() && unchanged();
      } finally {
        phase = allow && event.type !== "click" ? "pressed" : "spent";
        if (!allow) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }
    },
  };
  for (const event of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    doc.defaultView.addEventListener(event, guard.checkGesture, { capture: true, signal: controller.signal });
  }
  return {
    observation: state.observation,
    arm() {
      if (phase !== "pending") throw new Error("People Save gesture was already refused");
      phase = "armed";
    },
    stop() { controller.abort(); },
  };
}

export function parsePeopleGrid({ grid, assignment }: ReturnType<typeof observePeopleGrid>["observation"]) {
  if (!assignment.start || !assignment.end) throw new NewKronosDriverError("Missing People assignment dates");
  return { rows: readGridRows(grid), assignment: { start: gridDate(assignment.start), end: gridDate(assignment.end) } };
}

export async function readPeopleGrid(visit: KronosVisit, root: Frame) {
  const ready = await pollUntil(visit.clock, CONTROL_TIMEOUT_MS, async () => {
    visit.assertCurrent();
    const { observation } = await ui.grid(root).evaluate(observePeopleGrid, { watch: false, selectors: peopleSelectors }, { timeout: CONTROL_TIMEOUT_MS });
    visit.assertCurrent();
    return observation.grid.settled ? observation : null;
  });
  if (!ready.value) throw new NewKronosDriverError("The People pay rule grid did not finish loading");
  return parsePeopleGrid(ready.value);
}

export async function observePeopleSave(root: Frame, button: ElementHandle<HTMLElement | SVGElement>, emplId: string) {
  const observation = await ui.grid(root).evaluateHandle(observePeopleGrid, { watch: true, selectors: peopleSelectors }, { timeout: CONTROL_TIMEOUT_MS });
  try {
    return await observation.evaluateHandle(guardPeopleSave, { button, emplId, selectors: peopleSelectors, idPattern: employeeIdPattern });
  } finally {
    await observation.dispose();
  }
}
