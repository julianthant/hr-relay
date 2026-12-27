// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { filterQueueSurfaces, queueCards, QUEUE_STATUS_FILTER_GROUPS } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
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
