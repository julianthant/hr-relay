// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { queueCards } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { attentionQueueKeys, visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { queueMemberRollup } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { group, NOW, uuid, queueSectionsHost } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";
const { host, render, show } = queueSectionsHost();

it.each(["done", "failed"])("keeps the nested member total when the last %s page loads", async state => {
  const [parent, other, document] = group(10, "August", "running", [["Other", "running"], ["Document", "failed"]]);
  const [nested, failed, done, last] = group(12, "Document", "failed", [["Filing", "failed"], ["Form", "done"], ["Check", "done"]]);
  assert.ok(parent && document && other && nested && failed && done && last);
  const rows = [parent, other, QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent,
    ...documentAction(7, "Review document", "Check the document") }),
    done, state === "done" ? failed : last];
  const wells = [queueItemKey(parent)];
  await render(rows.filter(row => row !== other), { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 4 ended · 1 failed");
  assert.equal(host.querySelector("[data-queue-members] > span")?.textContent, "2 not loaded yet");
  await render(rows, { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 4 ended · 1 failed");
  assert.equal(host.querySelector("[data-queue-members] > span")?.textContent, "1 not loaded yet");
  await render([...rows, state === "done" ? last : failed], { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 4 ended · 1 failed");
  assert.doesNotMatch(host.textContent ?? "", /loaded/iu);
});

it("counts a loaded retry once and keeps the failed attempt selectable", async () => {
  const [parent, latest, sibling, failed] = group(10, "August", "done", [["Ann", "done"], ["Ben", "done"], ["Ann", "failed"]]);
  assert.ok(parent && latest && sibling && failed);
  const replacement = QueueSurfaceWireSchema.parse({ ...latest, itemId: failed.itemId, attempt: 2 });
  const wells = [queueItemKey(parent)];
  await render([parent, failed, replacement], { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 ended");
  assert.match(host.textContent ?? "", /1 failed/u);

  const rows = [parent, failed, sibling, replacement];
  await render(rows, { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 done");
  assert.doesNotMatch(host.textContent ?? "", /failed|loaded/iu);
  assert.ok(host.querySelector(`[data-demo-row-id="${replacement.runId}"]`));
  assert.ok(host.querySelector(`[data-demo-row-id="${sibling.runId}"]`));
  await render(rows, { wells, selectedRunId: failed.runId });
  assert.ok(host.querySelector(`[data-demo-row-id="${failed.runId}"] button[aria-label$=", failed"]`));
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 done");
});

it("counts a current retry alongside a nested inline group before and after its child loads", async () => {
  const [parent, latest, failed, document] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"], ["Document", "done"]]);
  const [nested, child] = group(13, "Document", "done", [["Page", "done"]]);
  assert.ok(parent && latest && failed && document && nested && child);
  const replacement = QueueSurfaceWireSchema.parse({ ...latest, itemId: failed.itemId, attempt: 2 });
  const rows = [parent, failed, replacement, QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent })];
  await render(rows);
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 ended");
  await render([...rows, child], { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 done");
  assert.doesNotMatch(host.textContent ?? "", /failed|loaded/iu);
  assert.ok(host.querySelector(`[data-demo-row-id="${child.runId}"]`));
});

it("keeps a missing nested failure visible even when retry attempts fill the apparent total", async () => {
  const [parent, latest, failed, document] = group(10, "August", "done", [["Ann", "done"], ["Ann", "failed"], ["Document", "done"]]);
  const [nested, page, missing] = group(13, "Document", "done", [["Page", "done"], ["Other", "failed"]]);
  const rows = [parent, failed, QueueSurfaceWireSchema.parse({ ...latest, itemId: failed.itemId, attempt: 2 }),
    QueueSurfaceWireSchema.parse({ ...nested, parent: document.parent }), page];
  const wells = [queueItemKey(parent)];
  await render(rows, { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  assert.equal(host.querySelector("[data-queue-members] > span")?.textContent, "1 not loaded yet");
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.equal(queueCards(rows).byRun.get(parent.runId)?.status, "failed");
  await render([...rows, missing], { wells });
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  assert.match(host.textContent ?? "", /1 failed/u);
  assert.doesNotMatch(host.textContent ?? "", /loaded/u);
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
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "4 of 4 ended");
  assert.equal(host.querySelector("[data-queue-members] > span")?.textContent, "1 not loaded yet");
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


it("keeps a failed filing separate from served attempts until the last sibling loads", async () => {
  const [owner, save, filed, sibling] = group(10, "August", "done", [["Save", "done"], ["File", "done"], ["Other", "done"]]);
  const link = { partitionDay: "2026-08-03", panelKind: "member", section: "logs", workflowId: save.workflowId, label: "Save", status: "done" };
  const members = ["failed", "filed"].map((state, index) => ({
    kind: "record", title: "Example", status: "done", statusLabel: "Saved", childRunIds: [save.runId, filed.runId],
    record: { runId: owner.runId, recordId: `${"a".repeat(64)}#emergency-contact#${index + 1}` },
    target: { ...link, runId: save.runId },
    filing: { state, saveLabel: "Saved", current: { ...link, runId: filed.runId, workflowId: "onbase", label: "OnBase Emergency Contact",
      status: state === "failed" ? "failed" : "done", attempt: 1, version: 5 } },
  }));
  const parent = QueueSurfaceWireSchema.parse({ ...owner, recordMembers: { runIds: [save.runId, filed.runId], members } });
  assert.ok(parent.surfaceKind === "operation");
  const partial = queueMemberRollup(parent, []);
  assert.deepEqual(queueMemberRollup(parent, [], new Map()), partial);
  assert.deepEqual(queueMemberRollup(parent, [save, filed], new Map([[parent.runId, [save, filed]]])), partial);
  assert.deepEqual(partial, { total: 3, terminal: 3, failed: 0, failedRecords: 1, missing: { count: 1, terminal: 1, failed: 0 } });
  const wells = [queueItemKey(parent)];
  await render([parent, save, filed], { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 ended · 1 failed record");
  assert.equal(host.querySelector("[data-queue-members] > span")?.textContent, "1 not loaded yet");
  await render([parent, save, filed, sibling], { wells });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 ended · 1 failed");
  assert.doesNotMatch(host.textContent ?? "", /loaded/u);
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

it("keeps an unanswered earlier document visible beside the completed retry's page", async () => {
  const [parent, latest, first] = group(10, "August", "done", [["Document", "done"], ["Document", "cancelled"]]);
  const [nested, page] = group(11, "Document", "done", [["Page", "done"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...first, needsSaveAnswer: true, cardLine: "Save unclear" });
  const retry = QueueSurfaceWireSchema.parse({ ...nested, parent: latest.parent, itemId: first.itemId, attempt: 2, memberRunIds: [uuid(20)] });
  const rows = [parent, pending, retry, QueueSurfaceWireSchema.parse({ ...page, runId: uuid(20) })];
  await render(rows, { wells: [queueItemKey(parent)] });
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Save unclear · 2 of 2 ended · 1 cancelled");
  assert.equal(host.querySelector(`tr[data-demo-row-id="${first.runId}"] [data-queue-member-word]`)?.textContent, "Unclear save");
  assert.deepEqual(attentionQueueKeys(rows), [first.runId]);
  assert.equal(visibleQueueKeys(rows).filter(key => key === uuid(20)).length, 1);
});
