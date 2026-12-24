// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { groupChoices, shownGrouping, valueGroups } from "../../../../src/dashboard/surfaces/queue/queue-grouping-model.js";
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

const department = (value?: string) => value === undefined ? {} : { facts: { state: "present", value: [{ label: "EID", value: "10000001" }, { label: "Department", value, groupable: true }] } };
const byDepartment = { listing: { sort: "attention", order: "oldest", group: "fact:Department" } } as const;
const headings = () => drawn().filter(text => text?.startsWith("#"));

it("groups by a fact of the runs, its values by name and the runs without one last", async () => {
  await render([["Ann", "Library"], ["Ben", "Dining"], ["Cam", "Library"], ["Dan"]].map(([title, value], index) => run(index + 1, title ?? "", "done", department(value))), byDepartment);
  assert.deepEqual(drawn(), ["# Dining 1", "Ben", "# Library 2", "Cam", "Ann", "# No department 1", "Dan"]);
});

it.each([
  [["Library", "Library"], "# Library 1"],
  [["Library", "Dining"], "# Mixed 1"],
  [["Library", undefined], "# Mixed 1"],
  [[undefined, undefined], "# No department 1"],
])("puts a group whose people have %j under %s", async (values, expected) => {
  const [parent, ...people] = group(60, "August", "done", [["Ann", "done"], ["Ben", "done"]]);
  assert.ok(parent);
  await render([parent, ...people.map((person, index) => run(61 + index, person.title, "done", { parent: person.parent, ...department(values[index]) }))], byDepartment);
  assert.deepEqual(headings(), [expected]);
});

it("groups by the newest attempt of each person", async () => {
  const [parent, ann] = group(60, "August", "done", [["Ann", "done"], ["Ben", "done"], ["Ann", "failed"]]);
  assert.ok(parent && ann);
  const known = { parent: ann.parent, ...department("Library") };
  await render([parent, run(61, "Ann", "done", { ...known, attempt: 2 }), run(62, "Ben", "done", known), run(63, "Ann", "failed", { parent: ann.parent, itemId: ann.itemId })], byDepartment);
  assert.deepEqual(headings(), ["# Library 1"]);
});

it("asks once for each card whether it needs the operator", () => {
  const rows = ["Library", "Dining", undefined].map((value, index) => run(index + 1, "Ann", "done", department(value)));
  const asked: unknown[] = [];
  const needsYou = (row: unknown) => {
    asked.push(row);
    return false;
  };
  valueGroups(rows, "fact:Department", new Map(), { order: "newest", nowIso: NOW, needsYou });
  assert.deepEqual(asked, rows);
});

it("offers a fact by its label only while a run on screen has a value to group by", () => {
  const labels = (runs: readonly QueueSurfaceWire[]) => groupChoices(runs).map(choice => choice.label);
  const fixed = ["None", "Status", "Run type", "Started by"];
  assert.deepEqual(labels(RUNS), fixed);
  assert.deepEqual(labels([...RUNS, run(6, "Ann", "done", department("Library")), run(7, "Ben", "done", department("Dining"))]), [...fixed, "Department"]);
});

it("shows Status for a fact that no run on screen has", () => {
  assert.equal(shownGrouping("fact:Department", groupChoices(RUNS)), "status");
  assert.equal(shownGrouping("started-by", groupChoices([])), "started-by");
  assert.equal(shownGrouping("fact:Department", groupChoices([run(6, "Ann", "done", department("Library"))])), "fact:Department");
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
