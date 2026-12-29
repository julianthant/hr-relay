// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { it } from "vitest";
import { dsSize } from "../../../../src/dashboard/ds/theme/tokens.js";
import { filterQueueSurfaces } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { queueMemberSelection } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { QueuePanel, type QueueHandlers, type QueueViewState } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueSurfaceWireSchema, type QueueMemberSelection, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, pointer, sections, show } = queueSectionsHost();
const WAITS = "awaiting-approval";
const DUO = { state: "present", kind: "duo", system: "ucpath", since: NOW };

type Listing = ComponentProps<typeof QueuePanel>["listing"];
type Selection = Readonly<{ selectedRunId?: string; selectedMember?: QueueMemberSelection }>;

function startSession(id: number, layout: "items" | "batch" = "items") {
  return { session: { state: "present", itemScope: layout === "batch" ? "session" : "workflow", sessionId: uuid(id),
    presentation: { layout, groupInQueue: true, version: 1, startedAt: NOW } } };
}

function queue(initial: Selection = {}, { stale = false } = {}) {
  const opened: string[] = [];
  const openedRuns: string[] = [];
  let selection = initial;
  let rows: readonly QueueSurfaceWire[] = [];
  const select = (name: string, next: Selection) => {
    opened.push(name);
    if (next.selectedRunId !== undefined) openedRuns.push(next.selectedRunId);
    selection = next;
  };
  const handlers: QueueHandlers = {
    onSelect: runId => select(rows.find(row => row.runId === runId)?.title ?? runId, { selectedRunId: runId }),
    onOpenMember: member => select(member.title, { selectedRunId: member.target.runId, selectedMember: queueMemberSelection(member) }),
    onToggleWell: () => undefined,
    ...(stale ? {} : { onAction: () => undefined }),
  };
  let listing: Listing;
  const draw = (next: readonly QueueSurfaceWire[] = rows, shown: Listing = listing) => {
    rows = next;
    listing = shown;
    const state: QueueViewState = { ...selection, nowIso: NOW, openWells: new Set<string>(), panelWorkflowId: "sections-fixture" };
    return show(createElement(QueuePanel, { surfaces: rows, state, handlers, workflowLabelOf: () => "Sections fixture", listing, panel: { panelLabel: "Sections fixture" } }));
  };
  const press = async (at = 0) => {
    const button = reviewButtons()[at];
    assert.ok(button, "no review count is drawn");
    button.focus();
    await act(async () => button.click());
    await draw();
    return document.activeElement === button;
  };
  return { opened, openedRuns, draw, press };
}

function reviewButtons(): HTMLButtonElement[] {
  return [...host.querySelectorAll<HTMLButtonElement>("button[data-queue-review]")];
}

const reviewTexts = () => reviewButtons().map(button => button.textContent);
const reviewCards = () => reviewButtons().map(button => button.closest("[data-demo-row-id]")?.getAttribute("data-demo-row-id"));
const reviewName = () => reviewButtons()[0]?.getAttribute("aria-label");

function withStatus(rows: readonly QueueSurfaceWire[], title: string, status: string): readonly QueueSurfaceWire[] {
  return rows.map(row => row.title === title ? QueueSurfaceWireSchema.parse({ ...row, status }) : row);
}

it("counts only the people who wait for a review in a folded group and opens each one in turn", async () => {
  const { opened, draw, press } = queue();
  await draw(group(10, "August", "running", [["Ann", WAITS], ["Ben", "done"], ["Cy", WAITS], ["Di", "blocked"], ["Ed", "failed"]]));
  assert.deepEqual(reviewTexts(), ["2 need review"]);
  assert.equal(reviewName(), "2 need review, open Ann");
  assert.equal(reviewButtons()[0]?.tabIndex, 0);
  assert.equal(await press(), true);
  assert.equal(reviewName(), "2 need review, open Cy");
  assert.equal(await press(), true);
  assert.equal(await press(), true);
  assert.deepEqual(opened, ["Ann", "Cy", "Ann"]);
});

it("goes on to the person after the one just reviewed and returns to the one passed over", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(12) });
  const rows = group(10, "August", "running", [["Ann", WAITS], ["Ben", WAITS], ["Cy", WAITS]]);
  await draw(rows);
  await draw(withStatus(rows, "Ben", "running"));
  assert.deepEqual(reviewTexts(), ["2 need review"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Cy", "Ann"]);
});

it("does not reopen the last person who waits while that person is open, and drops the count at zero", async () => {
  const { opened, draw, press } = queue();
  const rows = group(10, "August", "running", [["Ann", WAITS], ["Ben", "done"]]);
  await draw(rows);
  assert.equal(reviewName(), "1 needs review, open Ann");
  await press();
  assert.equal(reviewName(), "1 needs review, Ann is open");
  assert.equal(reviewButtons()[0]?.getAttribute("aria-disabled"), "true");
  assert.equal(await press(), true);
  assert.deepEqual(opened, ["Ann"]);
  await draw(withStatus(rows, "Ann", "running"));
  assert.deepEqual(reviewTexts(), []);
});

it.each([
  { state: "a Duo approval", status: WAITS, extra: { operatorWait: DUO } },
  { state: "a save without an answer", status: WAITS, extra: { needsSaveAnswer: true } },
  { state: "an unconfirmed write", status: "blocked", extra: {} },
  { state: "a failure", status: "failed", extra: {} },
  { state: "a workflow that is no longer available", status: WAITS, extra: { workflowUnavailable: true } },
  { state: "records that cannot be read", status: WAITS, extra: { pauseControl: { state: "unavailable", expectedVersion: 1 } } },
])("does not offer $state as a review", async ({ status, extra }) => {
  const [parent, ann, ben, cy] = group(10, "August", "running", [["Ann", status], ["Ben", "done"], ["Cy", WAITS]]);
  await queue().draw([parent, QueueSurfaceWireSchema.parse({ ...ann, ...extra }), ben, cy]);
  assert.deepEqual(reviewTexts(), ["1 needs review"]);
  assert.equal(reviewName(), "1 needs review, open Cy");
});

it("offers no count from a kept day and says it once when the day is current", async () => {
  const rows = group(10, "August", "running", [["Ann", WAITS], ["Ben", "done"]]);
  await queue({}, { stale: true }).draw(rows);
  assert.deepEqual(reviewTexts(), []);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 person to check · 1 of 2 done");
  await queue().draw(rows);
  assert.deepEqual(reviewTexts(), ["1 needs review"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 of 2 done");
});

it("says how many people of the group are not loaded", async () => {
  const [parent, ann] = group(10, "August", "running", [["Ann", WAITS], ["Ben", "running"], ["Cy", "running"]]);
  await queue().draw([parent, ann]);
  assert.deepEqual(reviewTexts(), ["1 loaded needs review"]);
  assert.equal(reviewName(), "1 loaded needs review, open Ann, 2 people not loaded");
});

it("opens the latest attempt of a person when an earlier attempt is shown", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(3) });
  const session = startSession(90, "batch");
  await draw([run(3, "Ann, first", "failed", session), run(2, "Ann, second", WAITS, { ...session, itemId: uuid(3), attempt: 2 }), run(1, "Ben", WAITS, session)]);
  assert.deepEqual(reviewTexts(), ["2 need review"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Ann, second", "Ben"]);
});

it("opens the record that needs a review and leaves out a record that is ready", async () => {
  const { opened, draw, press } = queue();
  const [parent] = group(10, "Scan", WAITS, []);
  const records = [["Ann", "Ready"], ["Ben", "Needs review"], ["Cy", "Needs lookup"]].map(([title, statusLabel], index) => {
    const record = { runId: parent.runId, recordId: `${"a".repeat(64)}#emergency-contact#${String(index + 1)}` };
    return { kind: "record", record, title, status: WAITS, statusLabel, childRunIds: [],
      target: { runId: parent.runId, status: WAITS, partitionDay: "2026-08-03", panelKind: "review", section: "review", workflowId: "sections-fixture", label: "Scan", record } };
  });
  await draw([QueueSurfaceWireSchema.parse({ ...parent, recordMembers: { members: records, runIds: [] } })]);
  assert.deepEqual(reviewTexts(), ["2 need review"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Ben", "Cy"]);
});

it("counts the reviews of hires started together once, on the first card that waits, apart from another start", async () => {
  const { opened, draw, press } = queue();
  const hires = Array.from({ length: 20 }, (_, index) => run(index + 1, `Hire ${String(index + 1)}`, [4, 9].includes(index) ? WAITS : "running", startSession(90)));
  await draw([...hires, run(31, "Other", WAITS, startSession(91)), run(32, "Alone", WAITS)]);
  assert.deepEqual(reviewCards(), [uuid(5), uuid(31)]);
  assert.deepEqual(reviewTexts(), ["2 need review", "1 needs review"]);
  assert.equal(await press(), true);
  assert.equal(await press(), true);
  assert.deepEqual(opened, ["Hire 5", "Hire 10"]);
  await draw(withStatus(hires, "Hire 5", "running"));
  assert.equal(reviewName(), "1 needs review, Hire 10 is open");
  await draw(hires.slice(4, 5));
  assert.equal(reviewName(), "1 needs review, open Hire 5");
});

it("keeps a hire with an I-9 lookup in the count of its start", async () => {
  const { opened, draw, press } = queue();
  const [hire, lookup] = group(10, "Ann", WAITS, [["Ann lookup", "done"]]);
  await draw([run(20, "Ben", WAITS, startSession(90)), QueueSurfaceWireSchema.parse({ ...hire, ...startSession(90) }), lookup]);
  assert.deepEqual(reviewCards(), [uuid(10)]);
  assert.deepEqual(reviewTexts(), ["2 need review"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Ann", "Ben"]);
});

type Filed = Readonly<{ title: string; state: string; current: string; target?: string }>;

function filedRecords(owner: QueueSurfaceWire, records: readonly Filed[]) {
  const members = records.map(({ title, state, current, target = current }, index) => {
    const run = (runId: string) => ({ runId, status: WAITS, partitionDay: "2026-08-03", panelKind: "run", workflowId: "sections-fixture", section: "logs" });
    return { kind: "record", record: { runId: owner.runId, recordId: `${"a".repeat(64)}#emergency-contact#${String(index + 1)}` }, title, status: "running",
      statusLabel: "Saving", childRunIds: [current], target: { ...run(target), label: "Save" },
      filing: { state, current: { ...run(current), label: "OnBase Emergency Contact", attempt: 1, version: 1 } } };
  });
  return QueueSurfaceWireSchema.parse({ ...owner, recordMembers: { members, runIds: [...new Set(records.map(record => record.current))] } });
}

it("offers a record only when the run that holds its review is loaded and confirmed", async () => {
  const [parent, save] = group(10, "Scan", "running", [["Ann save", WAITS]]);
  await queue().draw([filedRecords(parent, [
    { title: "Ann", state: "review", current: save.runId }, { title: "Ben", state: "review", current: uuid(50) },
    { title: "Cy", state: "verification", current: save.runId }, { title: "Di", state: "filed", current: uuid(51) },
  ]), save]);
  assert.deepEqual(reviewTexts(), ["1 loaded needs review"]);
  assert.equal(reviewName(), "1 loaded needs review, open Ann, 1 person not loaded");
});

it("opens the run a record waits on while an earlier run of that record is shown", async () => {
  const [parent, annSave, benSave] = group(10, "Scan", "running", [["Ann save", WAITS], ["Ben save", WAITS]]);
  const owner = filedRecords(parent, [
    { title: "Ann", state: "review", current: annSave.runId, target: parent.runId }, { title: "Ben", state: "review", current: benSave.runId, target: parent.runId },
  ]);
  assert.ok(owner.surfaceKind === "operation" && owner.recordMembers);
  const { opened, openedRuns, draw, press } = queue({ selectedRunId: parent.runId, selectedMember: queueMemberSelection(owner.recordMembers.members[0]) });
  await draw([owner, annSave, benSave]);
  assert.equal(reviewName(), "2 need review, open Ann");
  assert.equal(reviewButtons()[0]?.hasAttribute("aria-disabled"), false);
  await press();
  assert.equal(reviewName(), "2 need review, open Ben");
  await press();
  assert.deepEqual(opened, ["Ann", "Ben"]);
  assert.deepEqual(openedRuns, [annSave.runId, benSave.runId]);
  await draw([owner, QueueSurfaceWireSchema.parse({ ...annSave, needsSaveAnswer: true }), benSave]);
  assert.equal(reviewName(), "1 needs review, Ben is open");
});

const hire = (index: number, title: string, status: string, extra: Record<string, unknown> = {}) =>
  run(index, title, status, { workflowId: "onboarding", ...startSession(90), ...extra });
const department = (value: string) => ({ facts: { state: "present", value: [{ label: "Department", value, groupable: true }] } });

it("puts the count of an Onboarding start on the first hire shown and opens the hires in the order shown", async () => {
  const { opened, draw, press } = queue();
  await draw([hire(4, "Dee", "running"), hire(3, "Cy", WAITS, department("Arts")), hire(2, "Ben", WAITS, department("Works")), hire(1, "Ann", "running")]);
  assert.deepEqual(sections(), ["# attention", "Ben", "Cy", "# active", "Ann", "Dee"]);
  assert.deepEqual(reviewCards(), [uuid(2)]);
  assert.deepEqual(reviewTexts(), ["2 need review"]);
  await press();
  await press();
  assert.deepEqual(opened.splice(0), ["Ben", "Cy"]);
  await draw(undefined, { sort: "attention", order: "oldest" });
  assert.deepEqual(reviewCards(), [uuid(3)]);
  await press();
  await press();
  assert.deepEqual(opened.splice(0), ["Ben", "Cy"]);
  await draw(undefined, { sort: "newest", group: "fact:Department" });
  assert.deepEqual(sections(), ["# value:Arts", "Cy", "# value:Works", "Ben", "# absent", "Ann", "Dee"]);
  assert.deepEqual(reviewCards(), [uuid(3)]);
});

it("goes on to the next hire shown after the one just answered and then to the one passed over", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(2) });
  const hires = [hire(3, "Cy", WAITS), hire(2, "Ben", WAITS), hire(1, "Ann", WAITS)];
  await draw(hires);
  assert.equal(reviewName(), "3 need review, open Cy");
  await draw(withStatus(hires, "Ben", "running"));
  assert.deepEqual(sections(), ["# attention", "Ann", "Cy", "# active", "Ben"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Cy", "Ann"]);
});

it("opens the hire served after the one just answered when all of them were queued at the same instant", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(2) });
  const hires = [hire(1, "Ann", WAITS, { startedAt: NOW }), hire(2, "Ben", WAITS, { startedAt: NOW }), hire(3, "Cy", WAITS, { startedAt: NOW })];
  await draw(hires);
  assert.deepEqual(sections(), ["# attention", "Ann", "Ben", "Cy"]);
  await draw(withStatus(hires, "Ben", "running"));
  assert.deepEqual(sections(), ["# attention", "Ann", "Cy", "# active", "Ben"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Cy", "Ann"]);
});

it("goes on to the next card drawn after an answered hire that stays in its Department group", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(3) });
  const hires = [hire(3, "Cy", WAITS, department("Arts")), hire(2, "Ben", WAITS, department("Works")), hire(1, "Ann", WAITS, department("Arts"))];
  await draw(hires, { sort: "newest", group: "fact:Department" });
  await draw(withStatus(hires, "Cy", "running"));
  assert.deepEqual(sections(), ["# value:Arts", "Ann", "Cy", "# value:Works", "Ben"]);
  assert.deepEqual(reviewCards(), [uuid(1)]);
  await press();
  await press();
  assert.deepEqual(opened, ["Ben", "Ann"]);
});

it("keeps the turn of an answered hire that leaves Needs you for its Department group", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(2) });
  const hires = [hire(3, "Cy", WAITS, department("Works")), hire(2, "Ben", WAITS, department("Arts")), hire(1, "Ann", WAITS, department("Works"))];
  await draw(hires, { sort: "attention", group: "fact:Department" });
  await draw(withStatus(hires, "Ben", "running"));
  assert.deepEqual(sections(), ["# attention", "Ann", "Cy", "# value:Arts", "Ben"]);
  await press();
  await press();
  assert.deepEqual(opened, ["Cy", "Ann"]);
});

it("keeps the count on its card while the pointer holds the list and a newer hire starts to wait", async () => {
  const { opened, draw, press } = queue();
  const hires = [hire(3, "Cy", WAITS), hire(2, "Ben", WAITS)];
  await draw(hires);
  await pointer("pointerover");
  await draw([...hires, hire(1, "Ann", WAITS)]);
  assert.deepEqual(sections(), ["# attention", "Ben", "Cy", "Ann"]);
  assert.deepEqual(reviewCards(), [uuid(2)]);
  await press();
  await press();
  await press();
  assert.deepEqual(opened, ["Ben", "Cy", "Ann"]);
});

it("counts only the hires a status filter shows, says so, and never opens a hidden hire", async () => {
  const { opened, draw, press } = queue({ selectedRunId: uuid(3) });
  const hires = [hire(4, "Ann, first", "failed"), hire(3, "Ben", WAITS), hire(2, "Ann", WAITS, { itemId: uuid(4), attempt: 2 })];
  await draw(filterQueueSurfaces(hires, ["failed"]).surfaces, { filter: { kind: "status", word: "failed" } });
  assert.deepEqual(reviewTexts(), ["1 shown needs review"]);
  assert.equal(reviewName(), "1 shown needs review, open Ann");
  await press();
  assert.equal(reviewName(), "1 shown needs review, Ann is open");
  assert.deepEqual(opened, ["Ann"]);
  await draw(filterQueueSurfaces(hires, ["needsYou"]).surfaces, { filter: { kind: "needsYou" } });
  assert.deepEqual(reviewTexts(), ["2 need review"]);
});

it("gives the count the height of a small control", async () => {
  await queue().draw(group(10, "August", "running", [["Ann", WAITS], ["Ben", "done"]]));
  assert.equal(reviewButtons()[0]?.classList.contains(dsSize.hSm), true);
});
