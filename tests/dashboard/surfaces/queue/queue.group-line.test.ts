// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { filterQueueSurfaces, queueCards, QUEUE_STATUS_FILTER_GROUPS } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { queueMemberRollup } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { group, NOW, run, uuid, queueSectionsHost } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";
const { host, render, show } = queueSectionsHost();

const SENTENCE = "UCPath has no employee with this ID.";

it.each([
  { status: "awaiting-approval", people: ["awaiting-approval", "awaiting-approval"], cardLine: "Approve the records",
    line: "Approve the records · 0 of 2 done", full: "Approve the records · 2 people to check · 0 of 2 done" },
  { status: "blocked", people: ["awaiting-approval", "done"], cardLine: "Confirm the save",
    line: "Confirm the save · 1 of 2 done", full: "Confirm the save · 1 person to check · 1 of 2 done" },
  { status: "failed", people: ["running", "failed"], cardLine: "Employee not found", message: SENTENCE,
    line: "Employee not found · 1 of 2 ended · 1 failed", full: `${SENTENCE} · 1 of 2 ended · 1 failed` },
])("shows what a $status group says itself first, and the people to check in the full text", async ({ status, people, cardLine, message, line, full }) => {
  const [parent, ...members] = group(10, "August", status, people.map((state, index) => [`Person ${String(index)}`, state] as const));
  const said = message === undefined ? {} : { liveMessage: { state: "present", value: message } };
  await render([QueueSurfaceWireSchema.parse({ ...parent, cardLine, ...said }), ...members]);
  const drawn = host.querySelector("[data-queue-line]");
  assert.equal(drawn?.textContent, line);
  assert.equal(drawn?.getAttribute("data-hover-label"), full);
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), full);
});

it("counts a refused Start once beside a completed group when both failure filters match", async () => {
  const rows = group(10, "August", "done", [["Ann", "done"], ["Ben", "done"]]);
  const starts = [{ commandId: uuid(50), workflowId: rows[0].workflowId, people: ["Sky Example"] }];
  const { counts, surfaces, failedStarts } = filterQueueSurfaces(rows, ["failed", "needsYou"], queueCards(rows), starts);
  assert.deepEqual(Object.fromEntries(counts), { all: 2, done: 1, failed: 1, needsYou: 1 });
  assert.deepEqual(surfaces, []);
  await render(surfaces, { listing: { failedStarts, filter: { kind: "status", word: "failed" } } });
  assert.equal(host.querySelectorAll('[data-queue-mark="failed"]').length, 1);
  assert.match(host.textContent ?? "", /Sky Example/u);
});

it("finds an unloaded failed group under Failed and Needs you or failed only once", () => {
  const rows = group(10, "August", "done", [["Ann", "failed"], ["Ben", "done"]]).slice(0, 1);
  const cards = queueCards(rows);
  assert.equal(cards.byRun.get(rows[0].runId)?.status, "failed");
  assert.deepEqual(Object.fromEntries(filterQueueSurfaces(rows, ["all"], cards).counts), { all: 1, failed: 1, done: 1, needsYou: 1 });
  assert.deepEqual(filterQueueSurfaces(rows, ["failed"]).surfaces, rows);
  assert.deepEqual(filterQueueSurfaces(rows, ["needsYou"]).surfaces, rows);
});

it("counts a retried member once when all attempts load and keeps the failed attempt selectable", async () => {
  const [parent, latest, sibling, failed] = group(10, "August", "done", [["Ann", "done"], ["Ben", "done"], ["Ann", "failed"]]);
  assert.ok(parent && latest && sibling && failed);
  const replacement = QueueSurfaceWireSchema.parse({ ...latest, itemId: failed.itemId, attempt: 2 });
  const wells = [queueItemKey(parent)];
  await render([parent, failed, replacement], { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  assert.match(host.textContent ?? "", /1 failed/u);

  const rows = [parent, failed, sibling, replacement];
  await render(rows, { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 done");
  assert.doesNotMatch(host.textContent ?? "", /failed|members loaded/iu);
  assert.ok(host.querySelector(`[data-demo-row-id="${replacement.runId}"]`));
  assert.ok(host.querySelector(`[data-demo-row-id="${sibling.runId}"]`));
  await render(rows, { wells, selectedRunId: failed.runId });
  assert.ok(host.querySelector(`[data-demo-row-id="${failed.runId}"] button[aria-label$=", failed"]`));
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 done");
});

it("counts a current retry alongside a nested inline group only after its child loads", async () => {
  const [parent, latest, failed, document] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"], ["Document", "done"]]);
  const [nested, child] = group(13, "Document", "done", [["Page", "done"]]);
  assert.ok(parent && latest && failed && document && nested && child);
  const replacement = QueueSurfaceWireSchema.parse({ ...latest, itemId: failed.itemId, attempt: 2 });
  const rows = [parent, failed, replacement, QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent })];
  await render(rows);
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  await render([...rows, child], { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 done");
  assert.doesNotMatch(host.textContent ?? "", /failed|members loaded/iu);
  assert.ok(host.querySelector(`[data-demo-row-id="${child.runId}"]`));
});

it("keeps a missing nested failure visible even when retry attempts fill the apparent total", async () => {
  const [parent, latest, failed, document] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"], ["Document", "done"]]);
  const [nested, page, missing] = group(13, "Document", "done", [["Page", "done"], ["Other", "failed"]]);
  const rows = [parent, failed, QueueSurfaceWireSchema.parse({ ...latest, itemId: failed.itemId, attempt: 2 }),
    QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent }), page];
  const wells = [queueItemKey(parent)];
  await render(rows, { wells });
  assert.match(host.textContent ?? "", /1 of 2 attempts loaded/u);
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.equal(queueCards(rows).byRun.get(parent.runId)?.status, "failed");
  await render([...rows, missing], { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.doesNotMatch(host.textContent ?? "", /attempts loaded/u);
});

it("counts shared records separately from retries and keeps an uncovered sibling visible", async () => {
  const [parent, latest, previous, first, document] = group(10, "August", "done",
    [["Ann", "done"], ["Ann", "failed"], ["Ann", "failed"], ["Document", "done"]]);
  const [nested, page, sibling] = group(14, "Document", "done", [["Page", "done"], ["Other", "failed"]]);
  const members = ["Ben", "Cal"].map((title, index) => ({ kind: "record", title, status: "done", statusLabel: "Done",
    record: { runId: nested.runId, recordId: `${"a".repeat(64)}#emergency-contact#${index + 1}` }, childRunIds: [page.runId],
    target: { runId: page.runId, partitionDay: "2026-08-03", panelKind: "member", section: "logs", workflowId: page.workflowId, label: "Page", status: "done" } }));
  const recordMembers = { runIds: [page.runId], members };
  const rows = [QueueSurfaceWireSchema.parse({ ...parent, warnings: { state: "present", count: 2, first: "Check the dates" } }), first,
    QueueSurfaceWireSchema.parse({ ...previous, itemId: first.itemId, attempt: 2 }), QueueSurfaceWireSchema.parse({ ...latest, itemId: first.itemId, attempt: 3 })];
  const wells = [queueItemKey(parent)];
  const covered = QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent, recordMembers, memberRunIds: [page.runId],
    memberRollup: { total: 1, terminal: 1, failed: 0 } });
  await render([...rows, covered], { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 done");
  assert.match(host.textContent ?? "", /Check the dates/u);
  assert.doesNotMatch(host.textContent ?? "", /failed|loaded/iu);
  const mixed = QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent, recordMembers });
  await render([...rows, mixed], { wells });
  assert.match(host.textContent ?? "", /0 of 1 attempt loaded/u);
  assert.match(host.textContent ?? "", /failed/u);
  await render([...rows, mixed, sibling], { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "4 of 4 ended");
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.doesNotMatch(host.textContent ?? "", /loaded/u);
});

it("retains a failed operation that ended before it produced any people", async () => {
  const [parent, latest, first, document] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"], ["Document", "failed"]]);
  const [empty] = group(13, "Document", "failed", []);
  await render([parent, first, QueueSurfaceWireSchema.parse({ ...latest, itemId: first.itemId, attempt: 2 }),
    QueueSurfaceWireSchema.parse({ ...empty, parent: document.parent })], { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 ended");
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.ok(host.querySelector(`tr[data-demo-row-id="${empty.runId}"]`));
});

async function press(label: string) {
  const button = host.querySelector<HTMLButtonElement>(`tr button[aria-label="${label}"]`);
  assert.ok(button);
  await act(async () => button.click());
}

async function chooseFirstAttempt() {
  const earlier = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(item => item.textContent?.includes("#1"));
  assert.ok(earlier);
  await act(async () => earlier.click());
}

it("ignores missing descendants of a superseded operation while retaining its history", async () => {
  const [parent, latest, first] = group(10, "August", "done", [["Document", "done"], ["Document", "failed"]]);
  const [old] = group(12, "Document", "failed", [["Page", "failed"]]);
  const rows = [parent, QueueSurfaceWireSchema.parse({ ...old, parent: first.parent }),
    QueueSurfaceWireSchema.parse({ ...latest, itemId: first.itemId, attempt: 2 })];
  await render(rows, { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "1 of 1 done");
  assert.doesNotMatch(host.textContent ?? "", /failed|loaded/iu);
  assert.ok(host.querySelector('tr button[aria-label="Attempts for Document"]'));
  assert.deepEqual(visibleQueueKeys(rows), [parent.runId, first.runId, latest.runId]);
});

function documentAction(rowRevision: number, label: string, first: string) {
  return { rowRevision, warnings: { state: "present", count: 1, first },
    actions: [{ key: "rerun", label, icon: "retry", intent: "primary", kind: "navigation",
      navigate: { kind: "rerun", expectedVersion: rowRevision }, placement: ["footer"] }] };
}

it.each(["failed", "partial"])("keeps a %s Document and its action beside a successful Page after Ann succeeds", async status => {
  const [parent, latest, first, owner] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"], ["Document", status]]);
  const [nested, page] = group(13, "Document", status, [["Page", "done"]]);
  const rows = [parent, first, QueueSurfaceWireSchema.parse({ ...latest, itemId: first.itemId, attempt: 2 }),
    QueueSurfaceWireSchema.parse({ ...nested, parent: owner.parent, ...documentAction(7, "Review document", "Check the document") }), page];
  await render(rows, { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  if (status === "failed") {
    assert.match(host.textContent ?? "", /1 failed/u);
    assert.equal(queueCards(rows).byRun.get(parent.runId)?.status, "failed");
  }
  const row = host.querySelector(`tr[data-demo-row-id="${nested.runId}"]`);
  assert.equal(row?.querySelector("[data-queue-member-word]")?.getAttribute("data-hover-label"), "Check the document");
  assert.ok(row?.querySelector('button[aria-label="Review document"]'));
  assert.ok(host.querySelector(`tr[data-demo-row-id="${page.runId}"]`));
  assert.equal(visibleQueueKeys(rows).filter(key => key === page.runId).length, 1);
});

it.each(["done", "failed"])("shows Document controls without counting its %s Page twice", async status => {
  const [parent, owner] = group(10, "August", "done", [["Document", status]]);
  const [nested, page] = group(11, "Document", status, [["Page", status]]);
  const { actions, rowRevision } = documentAction(6, "Open document", "Check the document");
  const rows = [parent, QueueSurfaceWireSchema.parse({ ...nested, parent: owner.parent, actions, rowRevision }), page];
  await render(rows, { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, status === "failed" ? "1 of 1 ended" : "1 of 1 done");
  if (status === "failed") assert.match(host.textContent ?? "", /1 failed/u);
  assert.ok(host.querySelector(`tr[data-demo-row-id="${nested.runId}"] button[aria-label="Open document"]`));
  assert.ok(host.querySelector(`tr[data-demo-row-id="${page.runId}"]`));
});

it("replaces an empty failed operation with its populated retry and selects each warning and action revision", async () => {
  const [parent, latest, first] = group(10, "August", "done", [["Document", "done"], ["Document", "failed"]]);
  const [empty] = group(12, "Document", "failed", []);
  const [populated, page] = group(11, "Document", "done", [["Page", "done"]]);
  const surfaces = [parent,
    QueueSurfaceWireSchema.parse({ ...empty, parent: first.parent, ...documentAction(3, "Inspect failure", "Document failed") }),
    QueueSurfaceWireSchema.parse({ ...populated, parent: latest.parent, itemId: first.itemId, attempt: 2, memberRunIds: [uuid(20)],
      ...documentAction(9, "Inspect result", "Check the result") }), QueueSurfaceWireSchema.parse({ ...page, runId: uuid(20) })];
  const targets: string[] = [];
  let selectedRunId: string | undefined;
  const draw = () => show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId, nowIso: NOW, openWells: new Set([queueItemKey(parent)]) },
    actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture",
    handlers: { onSelect: id => { selectedRunId = id; }, onToggleWell: () => undefined, onAction: (action, target) => {
      assert.ok(action.kind === "navigation" && action.navigate.kind === "rerun");
      targets.push([action.label, target.runId, target.expectedVersion, action.navigate.expectedVersion].join("/"));
    } },
  }));
  await draw();
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "1 of 1 done");
  assert.doesNotMatch(host.textContent ?? "", /failed/iu);
  assert.ok(host.querySelector(`tr[data-demo-row-id="${uuid(20)}"]`));
  assert.equal(host.querySelector("[data-queue-member-word]")?.getAttribute("data-hover-label"), "Check the result");
  await press("Inspect result");
  await press("Attempts for Document");
  await chooseFirstAttempt();
  assert.equal(selectedRunId, first.runId);
  await draw();
  assert.equal(host.querySelector("[data-queue-member-word]")?.getAttribute("data-hover-label"), "Document failed");
  await press("Inspect failure");
  assert.deepEqual(targets, [`Inspect result/${latest.runId}/9/9`, `Inspect failure/${first.runId}/3/3`]);
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "1 of 1 done");
  assert.equal(queueCards(surfaces).byRun.get(parent.runId)?.status, "done");
});

it("keeps equal item keys under different operations on their own lines", async () => {
  const [parent, ann, document] = group(10, "August", "done", [["Ann", "failed"], ["Document", "done"]]);
  const [nested, child] = group(12, "Document", "done", [["Ben", "done"]]);
  await render([parent, ann, QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent }),
    QueueSurfaceWireSchema.parse({ ...child, itemId: ann.itemId })], { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 ended");
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.ok(host.querySelector(`tr[data-demo-row-id="${ann.runId}"]`));
  assert.ok(host.querySelector(`tr[data-demo-row-id="${child.runId}"]`));
});

it("keeps a lone current failure under Failed while its group is running", async () => {
  const [parent, latest, first] = group(10, "August", "running", [["Ann", "failed"], ["Ann", "failed"]]);
  const rows = [parent, first, QueueSurfaceWireSchema.parse({ ...latest, itemId: first.itemId, attempt: 2 })];
  await render(rows, { wells: [queueItemKey(parent)] });
  assert.equal(queueCards(rows).byRun.get(parent.runId)?.status, "failed");
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "1 of 1 ended");
  assert.match(host.textContent ?? "", /1 failed/u);
});

it("opens a lone retried person's history and sends each action to the displayed attempt", async () => {
  const [parent, latest, first] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"]]);
  const actions = [{ key: "rerun", label: "Rerun", icon: "retry", intent: "primary", kind: "navigation",
    navigate: { kind: "rerun", expectedVersion: 1 }, placement: ["footer"] }];
  const surfaces = [parent, QueueSurfaceWireSchema.parse({ ...first, actions }),
    QueueSurfaceWireSchema.parse({ ...latest, itemId: first.itemId, attempt: 2, actions })];
  const targets: string[] = [];
  let selectedRunId: string | undefined;
  const draw = () => show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId, nowIso: NOW, openWells: new Set([queueItemKey(parent)]) },
    actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture",
    handlers: { onSelect: id => { selectedRunId = id; }, onToggleWell: () => undefined, onAction: (_, target) => { targets.push(target.runId); } },
  }));
  await draw();
  await press("Rerun");
  await press("Attempts for Ann");
  await chooseFirstAttempt();
  assert.equal(selectedRunId, first.runId);
  await draw();
  await press("Rerun");
  assert.deepEqual(targets, [latest.runId, first.runId]);
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "1 of 1 done");
});

it("counts a partial result as ended without claiming both people succeeded", async () => {
  await render(group(10, "August", "partial", [["Ann", "partial"], ["Ben", "done"]]));
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 ended");
});

const session = { state: "present", itemScope: "session", sessionId: uuid(90), presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: NOW } };

it.each([false, true])("explains a closed batch once when the first save also needs an answer=%s", async first => {
  const save = { session, needsSaveAnswer: true, cardLine: "Save unclear" };
  await render([run(12, "Ann", "cancelled", first ? save : { session }), run(13, "Ben", "cancelled", save)]);
  const line = host.querySelector("[data-queue-line]");
  assert.equal(line?.textContent, "Save unclear · 2 of 2 ended · 2 cancelled");
  assert.equal(line?.getAttribute("data-hover-label"), line?.textContent);
});

it.each([
  { shape: "mixed parked batch", rows: [run(1, "Ann", "blocked", { session }), run(2, "Ben", "awaiting-approval", { session })],
    matches: ["awaiting-approval", "blocked", "needsYou"], waiting: true },
  { shape: "failed member unloaded", rows: group(3, "July", "done", [["Ann", "failed"]]).slice(0, 1), matches: ["done", "failed", "needsYou"] },
  { shape: "running with a failure", rows: group(4, "July", "running", [["Ann", "running"], ["Ben", "failed"]]), matches: ["running", "failed", "needsYou"] },
  { shape: "retry after failure", rows: [run(8, "Ann", "failed"), run(7, "Ann", "done", { itemId: uuid(8), attempt: 2 })], matches: ["done", "failed", "needsYou"] },
  { shape: "partial", rows: [run(9, "Ann", "partial")], matches: ["partial"] },
  { shape: "cancelled", rows: [run(10, "Ann", "cancelled")], matches: ["cancelled"] },
  { shape: "two open saves in one cancelled batch", rows: [run(12, "Ann", "cancelled", { session, needsSaveAnswer: true }),
    run(13, "Ben", "cancelled", { session, needsSaveAnswer: true })], matches: ["cancelled", "needsYou"], waiting: true },
  { shape: "interrupted", rows: [run(11, "Ann", "interrupted")], matches: ["interrupted", "needsYou"] },
])("counts exactly the cards each filter shows for $shape", ({ rows, matches, waiting }) => {
  const cards = queueCards(rows);
  assert.equal(new Set(cards.byRun.values()).size, 1);
  for (const status of QUEUE_STATUS_FILTER_GROUPS.flatMap(group => group.statuses)) {
    const selected = filterQueueSurfaces(rows, [status], cards);
    const visible = status === "all" || matches.includes(status);
    assert.deepEqual(selected.surfaces, visible ? rows : []);
    assert.equal(selected.counts.get(status) ?? 0, Number(visible));
    assert.equal(selected.hidden, waiting && !visible ? 1 : 0);
  }
});

it("keeps a failed filing separate from served attempts until the last sibling loads", async () => {
  const [owner, save, filed, sibling] = group(10, "August", "done", [["Save", "done"], ["File", "done"], ["Other", "done"]]);
  const link = { partitionDay: "2026-08-03", panelKind: "member", section: "logs", workflowId: save.workflowId, label: "Save", status: "done" };
  const members = ["failed", "filed"].map((state, index) => ({
    kind: "record", title: "Example", status: "done", statusLabel: "Saved", childRunIds: [save.runId, filed.runId],
    record: { runId: owner.runId, recordId: `${"a".repeat(64)}#emergency-contact#${index + 1}` },
    target: { ...link, runId: save.runId },
    filing: { state, saveLabel: "Saved", current: { ...link, runId: filed.runId, workflowId: "onbase", label: "OnBase Emergency Contact", status: state === "failed" ? "failed" : "done", attempt: 1, version: 5 } },
  }));
  const parent = QueueSurfaceWireSchema.parse({ ...owner, recordMembers: { runIds: [save.runId, filed.runId], members } });
  assert.ok(parent.surfaceKind === "operation");
  const partial = queueMemberRollup(parent, []);
  assert.deepEqual(queueMemberRollup(parent, [], new Map()), partial);
  assert.deepEqual(queueMemberRollup(parent, [save, filed], new Map([[parent.runId, [save, filed]]])), partial);
  assert.deepEqual(partial, { total: 3, terminal: 3, failed: 0, failedRecords: 1, missing: { loaded: 0, total: 1, failed: 0 } });
  const wells = [queueItemKey(parent)];
  await render([parent, save, filed], { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 ended · 1 failed record");
  assert.match(host.textContent ?? "", /0 of 1 attempt loaded/u);
  await render([parent, save, filed, sibling], { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 ended · 1 failed");
  assert.doesNotMatch(host.textContent ?? "", /attempt loaded/u);
});

it("includes a completed group's warning in the card and accessible sentence without repeating live progress", async () => {
  const [parent, ...members] = group(10, "August", "done", [["Ann", "done"], ["Ben", "done"]]);
  const done = { ...parent, liveMessage: { state: "present", value: "Reading the last page" } };
  await render([QueueSurfaceWireSchema.parse(done), ...members]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 of 2 done");
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), "2 of 2 done");
  await render([QueueSurfaceWireSchema.parse({ ...done, warnings: { state: "present", count: 2, first: "Check the dates" } }), ...members]);
  const sentence = "2 of 2 done · 2 warnings: Check the dates";
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, sentence);
  assert.equal(host.querySelector("[data-queue-line]")?.getAttribute("data-hover-label"), sentence);
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), sentence);
});
