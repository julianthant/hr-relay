// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { groupChoices, valueGroups } from "../../../../src/dashboard/surfaces/queue/queue-grouping-model.js";
import { visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import type { QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, render, pointer } = queueSectionsHost();

const at = (clock: string) => ({ startedAt: `2026-08-03T${clock}:00.000Z` });
const BY_ASSISTANT = { startedBy: { kind: "assistant", readOnly: false } };

const RUNS = [
  run(1, "Early", "done", at("14:10")),
  run(2, "Failed", "failed", { ...at("14:50"), ...BY_ASSISTANT }),
  run(3, "Waiting", "queued", at("16:05")),
  run(4, "Working", "running", { ...at("16:40"), ...BY_ASSISTANT }),
  run(5, "Review", "awaiting-approval", at("14:30")),
];

const drawn = () => [...host.querySelectorAll("[data-queue-band], [data-demo-row-title]")].map(node =>
  node instanceof HTMLHeadingElement ? `# ${[...node.childNodes].map(part => part.textContent).join(" ")}` : node.textContent);

it.each([
  ["newest", ["# Needs you 1", "Review", "# Assistant 2", "Working", "Failed", "# You 2", "Waiting", "Early"]],
  ["oldest", ["# Needs you 1", "Review", "# Assistant 2", "Failed", "Working", "# You 2", "Early", "Waiting"]],
] as const)("groups by who started the run in the %s order, with Needs you on top", async (order, expected) => {
  await render(RUNS, { listing: { sort: "attention", order, group: "started-by" } });
  assert.deepEqual(drawn(), expected);
});

it("shows only the values while Attention first is off", async () => {
  await render(RUNS, { listing: { sort: "newest", order: "newest", group: "started-by" } });
  assert.deepEqual(drawn(), ["# Assistant 2", "Working", "Failed", "# You 3", "Waiting", "Review", "Early"]);
});

it.each([
  ["newest", ["# Running 1", "Working", "# Waiting to run 1", "Waiting", "# Needs you 1", "Review", "# Failed 1", "Failed", "# Done 1", "Early"]],
  ["attention", ["# Needs you 1", "Review", "# Running 1", "Working", "# Waiting to run 1", "Waiting", "# Failed 1", "Failed", "# Done 1", "Early"]],
] as const)("keeps the Status headings in the %s sort", async (sort, expected) => {
  await render(RUNS, { listing: { sort, order: "newest", group: "status" } });
  assert.deepEqual(drawn(), expected);
});

it("groups by run type", async () => {
  await render([run(1, "Real", "done"), run(2, "Trial", "done", { dryRun: true })], { listing: { sort: "attention", group: "run-type" } });
  assert.deepEqual(drawn(), ["# Dry run 1", "Trial", "# Live 1", "Real"]);
});

it.each([
  ["attention", ["Review", "Working", "Waiting", "Failed", "Early"]],
  ["newest", ["Working", "Waiting", "Failed", "Review", "Early"]],
  ["oldest", ["Early", "Review", "Failed", "Waiting", "Working"]],
] as const)("draws one list without headings for None, sorted by %s", async (sort, expected) => {
  await render(RUNS, { listing: { sort, order: "newest", group: "none" } });
  assert.deepEqual(drawn(), expected);
});

it("keeps a group one card and lifts it to Needs you for one waiting person", async () => {
  const people = (state: string) => group(60, "August", "running", [["One", "done"], ["Two", state]]);
  await render(people("running"), { listing: { sort: "attention", group: "started-by" } });
  assert.deepEqual(drawn(), ["# You 1", "August"]);
  await render(people("awaiting-approval"), { listing: { sort: "attention", group: "started-by" } });
  assert.equal(drawn()[0], "# Needs you 1");
});

const lookup = (index: number, title: string, session: number, extra = {}) => run(index, title, "done", {
  session: { state: "present", itemScope: "workflow", sessionId: uuid(session), presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: at("16:00").startedAt } }, ...extra,
});

it("puts a batch under the value its people share, and under Mixed when they differ", async () => {
  const shared = [lookup(11, "Ann", 700, BY_ASSISTANT), lookup(12, "Ben", 700, BY_ASSISTANT)];
  await render([...shared, run(1, "Early", "done")], { listing: { sort: "attention", group: "started-by" } });
  assert.deepEqual(drawn().filter(text => text?.startsWith("#")), ["# Assistant 1", "# You 1"]);
  await render([lookup(11, "Ann", 700, BY_ASSISTANT), lookup(12, "Ben", 700), run(1, "Early", "done")], { listing: { sort: "attention", group: "started-by" } });
  assert.deepEqual(drawn().filter(text => text?.startsWith("#")), ["# You 1", "# Mixed 1"]);
});

const department = (values: Readonly<Record<string, string>>) => ({ key: "department", label: "Department", valueOf: (surface: QueueSurfaceWire) => values[surface.title] });
const placing = { order: "oldest", nowIso: NOW, needsYou: () => false } as const;

it("orders the values by name and puts the runs without one last", () => {
  const rows = ["Ann", "Ben", "Cam", "Dan"].map((title, index) => run(index + 1, title, "done"));
  const labels = (values: Readonly<Record<string, string>>) => valueGroups(rows, department(values), new Map(), placing)
    .filter(entry => entry.rows.length > 0).map(entry => [entry.label, entry.rows.length]);
  assert.deepEqual(labels({ Ann: "Library", Ben: "Dining", Cam: "Library" }), [["Dining", 1], ["Library", 2], ["No department", 1]]);
  assert.deepEqual(labels({}), [["", 4]]);
});

it("reads the value of a group from its people when it has none of its own", () => {
  const [parent, ...people] = group(60, "August", "done", [["Ann", "done"], ["Ben", "done"]]);
  assert.ok(parent);
  const label = (values: Readonly<Record<string, string>>) => valueGroups([parent], department(values), new Map([[uuid(60), people]]), placing).find(entry => entry.rows.length > 0)?.label;
  assert.equal(label({ Ann: "Library", Ben: "Library" }), "Library");
  assert.equal(label({ Ann: "Library", Ben: "Dining" }), "Mixed");
  assert.equal(label({ Ann: "Library" }), "Mixed");
});

it("offers a value only while a run has it, and keeps the chosen one", () => {
  const labels = (...input: Parameters<typeof groupChoices>) => groupChoices(...input).map(choice => choice.label);
  assert.deepEqual(labels(RUNS, "status"), ["None", "Status", "Run type", "Started by"]);
  assert.deepEqual(labels([], "status"), ["None", "Status"]);
  assert.deepEqual(labels([], "started-by"), ["None", "Status", "Started by"]);
});

it.each([
  ["started-by", [5, 2, 4, 1, 3]],
  ["none", [5, 1, 2, 3, 4]],
] as const)("steps through the runs in the order %s draws them", (grouping, expected) => {
  assert.deepEqual(visibleQueueKeys(RUNS, "attention", NOW, { order: "oldest", group: grouping }), expected.map(uuid));
});

it("keeps a run in its group while the pointer is in the list and never hides it", async () => {
  const listing = { sort: "attention", group: "started-by" } as const;
  await render([run(1, "First", "running", at("14:10")), run(2, "Second", "done", { ...at("13:10"), ...BY_ASSISTANT })], { listing });
  await pointer("pointerover");
  await render([run(1, "First", "awaiting-approval", at("14:10")), run(2, "Second", "done", { ...at("13:10"), ...BY_ASSISTANT }), run(3, "New", "running", at("16:20"))], { listing });
  assert.deepEqual(drawn(), ["# Assistant 1", "Second", "# You 2", "First", "New"]);
  await pointer("pointerout");
  assert.deepEqual(drawn(), ["# Needs you 1", "First", "# Assistant 1", "Second", "# You 1", "New"]);
});
