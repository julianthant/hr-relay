import type { Frame, Locator } from "playwright";
import { NEW_KRONOS_SEARCH_GO_TO_BUTTON } from "../../../../models/ui/new-kronos-timecard.js";
import { PayRuleReadSchema, type PayRuleTarget } from "../../../../models/ui/new-kronos-pay-rule.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { isAuthenticatedNewKronosUrl } from "../session.js";
import { CONTROL_TIMEOUT_MS, exactlyOne, NewKronosDriverError, pollUntil, type KronosVisit } from "./driver-controls.js";
import { closeSearchPanel, selectEmployeeInPanel } from "./employee-panel.js";
import { peopleEmployee, readPeopleGrid } from "./pay-rule-grid.js";
import { payRuleUi as ui } from "./pay-rule-ui-registry.js";

export async function peopleClick(visit: KronosVisit, control: Locator, id: string) {
  visit.assertCurrent();
  await control.click({ timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  recordBrowserAction("clicked", id);
}

async function openEmployee(visit: KronosVisit, target: PayRuleTarget) {
  const { page, clock, assertCurrent } = visit;
  assertCurrent();
  if (!isAuthenticatedNewKronosUrl(page.url()) && !ui.peopleFrames(page).includes(page.mainFrame())) {
    throw new NewKronosDriverError("Expected the authenticated Kronos application");
  }
  if (!isAuthenticatedNewKronosUrl(ui.home(page))) throw new NewKronosDriverError("Expected the Kronos People origin");
  await page.goto(ui.home(page), { waitUntil: "domcontentloaded", timeout: 30_000 });
  assertCurrent();
  if (!isAuthenticatedNewKronosUrl(page.url())) throw new NewKronosDriverError("Kronos returned to sign-in");
  const { root, selection, context } = await selectEmployeeInPanel(visit, target.emplId);
  if (selection.selectedCount !== 1 || selection.candidates.filter(row => row.employeeId === target.emplId).length !== 1) {
    throw new NewKronosDriverError("Expected one selected employee before opening People");
  }
  const goTo = await exactlyOne(assertCurrent, clock, root, NEW_KRONOS_SEARCH_GO_TO_BUTTON);
  await peopleClick(visit, goTo, NEW_KRONOS_SEARCH_GO_TO_BUTTON);
  const options = context === "portal-frame" ? [ui.peopleOption(root), ui.peopleOption(page)] : [ui.peopleOption(root)];
  const item = await pollUntil(clock, CONTROL_TIMEOUT_MS, async () => {
    assertCurrent();
    const counts = await Promise.all(options.map(option => option.count()));
    if (counts.reduce((a, b) => a + b, 0) > 1) throw new NewKronosDriverError("Ambiguous Go To People option");
    return options[counts.indexOf(1)] ?? null;
  });
  if (item.value === null) throw new NewKronosDriverError("Go To People was unavailable");
  await peopleClick(visit, item.value, "new-kronos.people.open");
}

export function peopleFrame(visit: KronosVisit) {
  visit.assertCurrent();
  if (!isAuthenticatedNewKronosUrl(ui.home(visit.page))) throw new NewKronosDriverError("Expected the Kronos People origin");
  const frames = ui.peopleFrames(visit.page);
  if (frames.length !== 1 || !frames[0]) throw new NewKronosDriverError("Expected one People editor");
  return frames[0];
}

export async function assertPerson(visit: KronosVisit, root: Frame, target: PayRuleTarget) {
  if (peopleFrame(visit) !== root || await peopleEmployee(visit, root) !== target.emplId) {
    throw new NewKronosDriverError("The People editor does not match the selected employee");
  }
}

export async function openPayRules(visit: KronosVisit, target: PayRuleTarget) {
  await openEmployee(visit, target);
  const ready = await pollUntil(visit.clock, 45_000, async () => {
    visit.assertCurrent();
    const roots = ui.peopleFrames(visit.page);
    if (roots.length > 1) throw new NewKronosDriverError("Multiple People editors are open");
    const root = roots[0];
    return root && await ui.person(root).count() === 1 ? root : null;
  });
  const root = ready.value;
  if (!root) throw new NewKronosDriverError("The People editor did not load");
  await assertPerson(visit, root, target);
  await closeSearchPanel(visit);
  await assertPerson(visit, root, target);
  await ui.timekeeper(root).waitFor({ state: "visible", timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  if (!await ui.column(root).isVisible()) await peopleClick(visit, ui.timekeeper(root), "new-kronos.people.timekeeper");
  visit.assertCurrent();
  await ui.column(root).waitFor({ state: "visible", timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  if (await ui.save(root).getAttribute("disabled", { timeout: CONTROL_TIMEOUT_MS }) === null) {
    throw new NewKronosDriverError("People has pending edits before the pay rule read");
  }
  const rows = await readPeopleGrid(visit, root);
  const emplId = await peopleEmployee(visit, root);
  await assertPerson(visit, root, target);
  return { root, read: PayRuleReadSchema.parse({ rows, emplId, observedAt: visit.nowIso() }) };
}
