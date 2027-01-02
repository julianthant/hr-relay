// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it } from "vitest";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { filterQueueSurfaces, queueCards, QUEUE_STATUS_FILTER_GROUPS } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { attentionQueueKeys, queueKeyboardEntries } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { memberTarget } from "../../../../src/dashboard/surfaces/queue/queue-members-fold-model.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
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

it("counts a partial result as ended without claiming both people succeeded", async () => {
  await render(group(10, "August", "partial", [["Ann", "partial"], ["Ben", "done"]]));
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "2 of 2 ended");
});

it.each([
  { cardLine: undefined, lead: "" },
  { cardLine: "Could not load records", lead: "Could not load records · " },
  { cardLine: "Save unclear", lead: "" },
])("keeps a cancelled run's unanswered save visible with parent line $cardLine", async ({ cardLine, lead }) => {
  const [parent, first, second] = group(20, "August", "cancelled", [["Ann", "done"], ["Ben", "cancelled"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true, cardLine: "Save unclear" });
  const warned = QueueSurfaceWireSchema.parse({ ...parent, cardLine, warnings: { state: "present", count: 1, first: "Check the dates" } });
  const rows = [warned, first, pending];
  await render(rows);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, `${lead}Save unclear · 1 warning: Check the dates · 2 of 2 ended · 1 cancelled`);
  const button = host.querySelector<HTMLButtonElement>("tbody button");
  assert.ok(button);
  assert.equal(button.disabled, false);
  assert.match(host.querySelector("[data-queue-open]")?.getAttribute("aria-description") ?? "", /Check the dates/u);
  const full = `${lead}Save unclear · 1 person to check · 1 warning: Check the dates · 2 of 2 ended · 1 cancelled`;
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), full);
  assert.equal(host.querySelector("[data-queue-line]")?.getAttribute("data-hover-label"), full);
  assert.equal(host.querySelector("tbody")?.textContent, "BenUnclear save");
  assert.equal(host.querySelector("tbody button")?.getAttribute("aria-label"), "Ben, Sections fixture, unclear save");
  assert.deepEqual(attentionQueueKeys(rows), [pending.runId]);
  await render([parent, first, second]);
  assert.ok(host.querySelector("tbody") === null);
});

it("keeps a live parent message without a card line alongside the save and warning count", async () => {
  const [parent, first, second] = group(20, "August", "cancelling", [["Ann", "done"], ["Ben", "cancelled"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true, cardLine: "Save unclear" });
  const warned = QueueSurfaceWireSchema.parse({ ...parent, liveMessage: { state: "present", value: "Finishing the save first" },
    warnings: { state: "present", count: 1, first: "Check the dates" } });
  await render([warned, first, pending]);
  const line = host.querySelector("[data-queue-line]");
  const full = "Finishing the save first · Save unclear · 1 person to check · 1 warning: Check the dates · 2 of 2 ended · 1 cancelled";
  assert.equal(line?.textContent, "Finishing the save first · Save unclear · 1 warning: Check the dates · 2 of 2 ended · 1 cancelled");
  assert.equal(line?.getAttribute("data-hover-label"), full);
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), full);
});

it("shows the warning count and describes the full long warning on a held group", async () => {
  const [parent, first, second] = group(20, "August", "cancelled", [["Ann", "done"], ["Ben", "cancelled"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true, cardLine: "Save unclear" });
  const warning = "Check the dates against the original request before proceeding";
  const warned = QueueSurfaceWireSchema.parse({ ...parent, warnings: { state: "present", count: 1, first: warning } });
  await render([warned, first, pending]);
  const line = host.querySelector("[data-queue-line]");
  const full = `Save unclear · 1 person to check · 1 warning: ${warning} · 2 of 2 ended · 1 cancelled`;
  assert.equal(line?.textContent, "Save unclear · 1 warning · 2 of 2 ended · 1 cancelled");
  assert.equal(line?.getAttribute("data-hover-label"), full);
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), full);
  assert.deepEqual(attentionQueueKeys([warned, first, pending]), [pending.runId]);
});

it.each([
  { status: "done", terminal: 3, count: "2 of 2 ended · 1 cancelled", settledCount: "2 of 2 done" },
  { status: "running", terminal: 2, count: "1 of 2 done", settledCount: "1 of 2 done" },
])("opens an older unanswered attempt and counts the person once when the newer attempt is $status", async ({ status, terminal, count, settledCount }) => {
  const [parent, first, second] = group(20, "August", status, [["Ann", "done"], ["Ben", "cancelled"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true, cardLine: "Save unclear" });
  const newer = run(23, "Ben", status, { parent: second.parent, itemId: second.itemId, attempt: 2, startedAt: NOW });
  const card = QueueSurfaceWireSchema.parse({ ...parent, memberRunIds: [first.runId, second.runId, newer.runId],
    memberRollup: { total: 3, terminal, failed: 0 } });
  const opened: string[] = [];
  const rows = [card, first, pending, newer];
  await show(createElement(QueuePanel, {
    surfaces: rows, panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>(), panelWorkflowId: "sections-fixture" },
    handlers: { onSelect: runId => { opened.push(runId); } }, workflowLabelOf: () => "Sections fixture",
  }));
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, `Save unclear · ${count}`);
  assert.match(host.querySelector("[data-queue-open]")?.getAttribute("aria-description") ?? "", /1 person to check/u);
  assert.equal(host.querySelectorAll("tbody tr").length, 1);
  const button = host.querySelector<HTMLButtonElement>("tbody button");
  assert.ok(button);
  assert.equal(button.getAttribute("aria-label"), "Ben, Sections fixture, unclear save");
  await act(async () => button.click());
  assert.deepEqual(opened, [pending.runId]);
  assert.deepEqual(attentionQueueKeys(rows), [pending.runId]);

  const settled = [card, first, { ...second, cardLine: "Save unclear" }, newer];
  await render(settled);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, settledCount);
  assert.ok(host.querySelector("tbody") === null);
  assert.deepEqual(attentionQueueKeys(settled), []);
});

it("opens the solo parent from the row and the older unanswered attempt from its link while the newer run is selected", async () => {
  const [parent, first] = group(20, "August", "running", [["Ben", "cancelled"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...first, needsSaveAnswer: true, cardLine: "Save unclear" });
  const newer = run(22, "Ben", "running", { parent: first.parent, itemId: first.itemId, attempt: 2, startedAt: NOW });
  const card = QueueSurfaceWireSchema.parse({ ...parent, memberRunIds: [first.runId, newer.runId], memberRollup: { total: 2, terminal: 1, failed: 0 } });
  const opened: string[] = [];
  await show(createElement(QueuePanel, {
    surfaces: [card, pending, newer], panel: { panelLabel: "Sections fixture" },
    state: { selectedRunId: newer.runId, nowIso: NOW, openWells: new Set<string>(), panelWorkflowId: "sections-fixture" },
    handlers: { onSelect: runId => { opened.push(runId); } }, workflowLabelOf: () => "Sections fixture",
  }));
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Save unclear · 0 of 1 done");
  const main = host.querySelector<HTMLButtonElement>("[data-queue-open]");
  const link = host.querySelector<HTMLButtonElement>('[data-demo-row-link][aria-label="Open Sections fixture run, cancelled"]');
  assert.ok(main && link);
  assert.equal(link.disabled, false);
  assert.equal(link.tabIndex, 0);
  await act(async () => main.click());
  await act(async () => link.click());
  assert.deepEqual(opened, [parent.runId, pending.runId]);
});

function filingGroup(state: string) {
  const [parent, first, second] = group(20, "August", "cancelled", [["Ann", "done"], ["Ben", "cancelled"]]);
  const current = { runId: uuid(23), status: state === "damaged" ? "blocked" : state === "retrying" ? "running" : "failed",
    partitionDay: "2026-08-03", panelKind: "member", section: "logs",
    workflowId: "onbase", label: "OnBase Emergency Contact", attempt: 1, version: 1 };
  const members = [first, second].map(({ runId, title, status }, index) => ({
    kind: "record", record: { runId: parent.runId, recordId: `${"a".repeat(64)}#emergency-contact#${String(index + 1)}` },
    title, status, statusLabel: index ? "Save unclear" : "Saved",
    target: { runId, status, partitionDay: "2026-08-03", panelKind: "member", section: "logs", workflowId: "sections-fixture", label: "Contacts" },
    childRunIds: index ? [runId, ...state === "none" ? [] : [current.runId]] : [runId, second.runId],
    filing: index && state !== "none" ? { state, current } : undefined,
  }));
  const runIds = [first.runId, ...members[1].childRunIds];
  const card = QueueSurfaceWireSchema.parse({ ...parent, memberRollup: { total: runIds.length, terminal: 2, failed: 0 },
    memberRunIds: runIds, recordMembers: { members, runIds } });
  return { card, first, second, current, members, runIds };
}

it.each(["none", "damaged", "failed", "retrying"])("keeps the exact cancelled record ahead of filing state %s until settlement", async state => {
  const { card, first, second, current, members, runIds } = filingGroup(state);
  const pending = QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true, cardLine: "Save unclear" });
  const rows = [card, first, pending];
  const opened: string[] = [];
  const draw = (surfaces: QueueSurfaceWire[]) => show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>(), panelWorkflowId: "sections-fixture" },
    handlers: { onSelect: () => undefined, onOpenMember: member => { opened.push(member.target.runId); } }, workflowLabelOf: () => "Sections fixture",
  }));
  await draw(rows);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Save unclear · 2 of 2 ended · 1 cancelled");
  assert.equal(host.querySelector("tbody")?.textContent, "BenUnclear save");
  const button = host.querySelector<HTMLButtonElement>("tbody button");
  assert.equal(button?.getAttribute("aria-label"), "Ben, Sections fixture, unclear save");
  assert.ok(button);
  await act(async () => button.click());
  assert.deepEqual(opened, [second.runId]);
  const keys = attentionQueueKeys(rows);
  assert.equal(keys.length, 1);
  const entry = queueKeyboardEntries(rows).find(item => item.key === keys[0]);
  assert.ok(entry?.kind === "record");
  assert.equal(memberTarget(entry.member, entry.needsSaveAnswer).target.runId, second.runId);
  const { counts, hidden } = filterQueueSurfaces(rows, ["queued"]);
  assert.equal(hidden, 1);
  assert.equal(counts.get("needsYou"), 1);
  assert.equal(counts.get("cancelled"), 1);
  assert.equal(counts.get("failed"), undefined);
  assert.equal(counts.get("running"), undefined);
  const settled = QueueSurfaceWireSchema.parse({ ...card, recordMembers: { runIds, members: [members[0], { ...members[1], statusLabel: "Cancelled" }] } });
  await draw([settled, first, second]);
  if (state === "damaged") {
    assert.equal(host.querySelector("[data-queue-member-word]")?.textContent, "Mark as failed record is damaged");
    await act(async () => host.querySelector<HTMLButtonElement>("tbody button")?.click());
    assert.deepEqual(opened, [second.runId, current.runId]);
  }
  if (state === "none") {
    assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Cancelled1");
    assert.ok(host.querySelector("tbody") === null);
    assert.deepEqual(attentionQueueKeys([settled, first, second]), []);
    const shared = QueueSurfaceWireSchema.parse({ ...card, recordMembers: { runIds, members: [
      { ...members[0], target: members[1].target }, members[1],
    ] } });
    await draw([shared, first, pending]);
    assert.equal(host.querySelector("tbody")?.textContent, "BenUnclear save");
    assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Save unclear · 2 of 2 ended · 1 cancelled");
    assert.match(host.querySelector("[data-queue-open]")?.getAttribute("aria-description") ?? "", /1 person to check/u);
  }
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
