// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { filterQueueSurfaces, queueCards, QUEUE_STATUS_FILTER_GROUPS } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { queueStatusMark, queueStatusWord } from "../../../../src/dashboard/surfaces/shell/search/search-run-status.js";
import { attentionQueueKeys, queueKeyboardOrder } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { group, NOW, run, uuid, queueSectionsHost } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, render } = queueSectionsHost();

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
  assert.ok(host.querySelector("[data-demo-row-title]")?.classList.contains("truncate"));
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

it("keeps an unanswered save in keyboard attention until answered without changing the cancellation", async () => {
  const cancelled = run(1, "Ann", "cancelled");
  const pending = run(1, "Ann", "cancelled", { needsSaveAnswer: true, cardLine: "Save unclear" });
  assert.equal(queueStatusWord(pending), "Unclear save");
  assert.deepEqual(queueStatusMark(pending), { status: "parked", paused: false });
  assert.equal(queueStatusWord(cancelled), "Cancelled");
  await render([pending]);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
  assert.deepEqual(attentionQueueKeys([pending]), [pending.runId]);
  assert.deepEqual(filterQueueSurfaces([pending], ["cancelled"]).surfaces, [pending]);
  await render([cancelled]);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Cancelled1");
  assert.deepEqual(attentionQueueKeys([cancelled]), []);
});

it("shows the person with an unanswered save even in a folded cancelled group", async () => {
  const [parent, first, second] = group(20, "August", "cancelled", [["Ann", "done"], ["Ben", "cancelled"]]);
  const pending = QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true, cardLine: "Save unclear" });
  await render([parent, first, pending]);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
  assert.equal(host.querySelector("tbody")?.textContent, "BenUnclear save");
  assert.equal(host.querySelector("tbody button")?.getAttribute("aria-label"), "Ben, Sections fixture, unclear save");
  assert.deepEqual(attentionQueueKeys([parent, first, pending]), [pending.runId]);
});

it.each(["none", "damaged", "failed", "retrying"])("puts an approved save before filing state %s until answered", async state => {
  const [parent, first, second] = group(20, "August", "cancelled", [["Ann", "done"], ["Ben", "cancelled"]]);
  const members = [first, second].map(({ title, status, runId }, index) => {
    const target = { runId, status, partitionDay: "2026-08-03", panelKind: "member", section: "logs", workflowId: "sections-fixture", label: "Contacts" };
    const current = { ...target, runId: uuid(23), workflowId: "onbase", label: "OnBase Emergency Contact", attempt: 1, version: 1 };
    return { kind: "record", record: { runId: parent.runId, recordId: `${"a".repeat(64)}#emergency-contact#${index + 1}` },
      title, status, statusLabel: index ? "Cancelled" : "Saved", target, childRunIds: index ? [runId, current.runId] : [runId],
      filing: index && state !== "none" ? { state, current } : undefined };
  });
  const card = QueueSurfaceWireSchema.parse({ ...parent, memberRollup: { total: 3, terminal: 3, failed: 0 }, memberRunIds: [first.runId, second.runId, uuid(23)],
    recordMembers: { members, runIds: [first.runId, second.runId, uuid(23)] } });
  const rows = [card, first, QueueSurfaceWireSchema.parse({ ...second, needsSaveAnswer: true })];
  await render(rows);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Save unclear · 2 of 2 ended · 1 cancelled");
  assert.equal(host.querySelector("tbody")?.textContent, "BenUnclear save");
  assert.equal(host.querySelector("tbody button")?.getAttribute("aria-label"), "Ben, Sections fixture, unclear save");
  const order = queueKeyboardOrder(rows);
  assert.equal(order.attentionKeys.length, 1);
  const entry = order.entries.get(order.attentionKeys[0]);
  assert.ok(entry?.kind === "record");
  assert.equal(entry.member.target.runId, second.runId);
  const { counts, hidden } = filterQueueSurfaces(rows, ["queued"]);
  assert.equal(hidden, 1);
  assert.equal(counts.get("needsYou"), 1);
  assert.equal(counts.get("cancelled"), 1);
  assert.equal(counts.get("failed"), undefined);
  assert.equal(counts.get("running"), undefined);
  const answered = [card, first, second];
  await render(answered);
  if (state === "damaged") {
    assert.equal(host.querySelector("[data-queue-member-word]")?.textContent, "Mark as failed record is damaged");
    const restored = queueKeyboardOrder(answered);
    const filing = restored.entries.get(entry.key);
    assert.ok(filing?.kind === "record");
    assert.equal(filing.member.target.runId, uuid(23));
  }
  if (state !== "none") return;
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Cancelled1");
  assert.ok(host.querySelector("tbody") === null);
  assert.deepEqual(attentionQueueKeys(answered), []);
  assert.deepEqual(Object.fromEntries(filterQueueSurfaces(answered, ["all"]).counts), { all: 1, done: 1, cancelled: 1 });
});

const session = { state: "present", itemScope: "session", sessionId: uuid(90), presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: NOW } };

it("keeps the running count when a batch also needs a save answer", async () => {
  const rows = [run(12, "Ann", "running", { session }), run(13, "Ben", "cancelled", { session, needsSaveAnswer: true, cardLine: "Save unclear" })];
  await render(rows);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
  assert.equal(queueCards(rows).running.get(rows[0].workflowId), 1);
});

it.each([false, true])("explains a closed batch once when the first save also needs an answer=%s", async first => {
  const save = { session, needsSaveAnswer: true, cardLine: "Save unclear" };
  await render([run(12, "Ann", "cancelled", first ? save : { session }), run(13, "Ben", "cancelled", save)]);
  assert.equal(host.querySelector("[data-queue-band]")?.textContent, "Needs you1");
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
