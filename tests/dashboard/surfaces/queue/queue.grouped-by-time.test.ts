// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { formatDayTime, formatTime } from "../../../../src/dashboard/lib/date-format.js";
import { visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, render, pointer } = queueSectionsHost();

const at = (clock: string) => ({ startedAt: `2026-08-03T${clock}:00.000Z` });
const heading = (clock: string, count: number) => `# ${formatTime(`2026-08-03T${clock}:00.000Z`).replace(":00", "")} ${String(count)}`;

const RUNS = [
  run(1, "Early", "done", at("14:10")),
  run(2, "Failed", "failed", at("14:50")),
  run(3, "Waiting", "queued", at("16:05")),
  run(4, "Working", "running", at("16:40")),
  run(5, "Review", "awaiting-approval", at("14:30")),
];

const drawn = () => [...host.querySelectorAll("[data-queue-band], [data-queue-title-head]")].map(node =>
  node instanceof HTMLHeadingElement ? `# ${[...node.childNodes].map(part => part.textContent).join(" ")}` : node.textContent);

it.each([
  ["newest", ["# Needs you 1", "Review", heading("16:00", 2), "Working", "Waiting", heading("14:00", 2), "Failed", "Early"]],
  ["oldest", ["# Needs you 1", "Review", heading("14:00", 2), "Early", "Failed", heading("16:00", 2), "Waiting", "Working"]],
] as const)("groups the day by starting hour in the %s order, with Needs you on top", async (order, expected) => {
  await render(RUNS, { listing: { sort: "attention", order, group: "time" } });
  assert.deepEqual(drawn(), expected);
});

it("shows only hours while Attention first is off", async () => {
  await render(RUNS, { listing: { sort: "newest", order: "newest", group: "time" } });
  assert.deepEqual(drawn(), [heading("16:00", 2), "Working", "Waiting", heading("14:00", 3), "Failed", "Review", "Early"]);
});

it("counts a group once at its own time and lifts it to Needs you for one waiting person", async () => {
  const people = (state: string) => group(60, "August", "running", [["One", "done"], ["Two", state]]);
  await render(people("running"), { listing: { sort: "attention", group: "time" } });
  assert.deepEqual(drawn(), [heading("17:00", 1), "August"]);
  await render(people("awaiting-approval"), { listing: { sort: "attention", group: "time" } });
  assert.equal(drawn()[0], "# Needs you 1");
});

it("names the day of an earlier day's hour, so a day never shows the same heading twice", async () => {
  const startedAt = "2026-08-02T14:10:00.000Z";
  const session = { state: "present", itemScope: "workflow", sessionId: uuid(700), presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt } };
  const rows = [run(1, "Early", "done", at("14:30")), run(2, "Ann", "done", { session, ...at("16:20") })];
  await render(rows, { listing: { sort: "newest", order: "newest", group: "time" } });
  const earlier = formatDayTime("2026-08-02T14:00:00.000Z", undefined, new Date(NOW)).replace(":00", "");
  assert.deepEqual(drawn().filter(text => text?.startsWith("#")), [heading("14:00", 1), `# ${earlier} 1`]);
});

it("names the day of every hour when no shown run began today", async () => {
  const rows = [run(1, "Early", "done", { startedAt: "2026-08-02T14:10:00.000Z" }), run(2, "Late", "done", { startedAt: "2026-08-02T16:10:00.000Z" })];
  await render(rows, { listing: { sort: "newest", order: "newest", group: "time" } });
  const named = (clock: string) => `# ${formatDayTime(`2026-08-02T${clock}:00.000Z`, undefined, new Date(NOW)).replace(":00", "")} 1`;
  assert.deepEqual(drawn(), [named("16:00"), "Late", named("14:00"), "Early"]);
});

it("steps through the runs in the order the hours draw them", () => {
  assert.deepEqual(visibleQueueKeys(RUNS, "attention", NOW, { order: "oldest", group: "time" }), [5, 1, 2, 3, 4].map(uuid));
});

it("keeps a run in its hour while the pointer is in the list and never hides it", async () => {
  const listing = { sort: "attention", group: "time" } as const;
  await render([run(1, "First", "failed", at("14:10")), run(2, "Second", "done", at("13:10"))], { listing });
  await pointer("pointerover");
  await render([run(1, "First", "running", at("16:10")), run(2, "Second", "done", at("13:10")), run(3, "New", "running", at("16:20"))], { listing });
  assert.deepEqual(drawn(), [heading("14:00", 1), "First", heading("13:00", 1), "Second", heading("16:00", 1), "New"]);
  await pointer("pointerout");
  assert.deepEqual(drawn(), [heading("16:00", 2), "New", "First", heading("13:00", 1), "Second"]);
});
