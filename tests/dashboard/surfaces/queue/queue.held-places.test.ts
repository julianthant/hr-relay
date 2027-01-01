// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, type ComponentProps } from "react";
import { it } from "vitest";
import type { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

type Listing = ComponentProps<typeof QueuePanel>["listing"];

const { host, render, sections, pointer } = queueSectionsHost();

it("keeps runs in their section and place while the pointer is in the list, then sorts them", async () => {
  await render([run(1, "First", "running"), run(2, "Second", "running")]);
  await pointer("pointerover");
  await render([run(1, "First", "done"), run(2, "Second", "running"), run(0, "New", "running")]);
  assert.deepEqual(sections(), ["# active", "First", "Second", "New"]);
  assert.ok(host.querySelector('[data-queue-mark="verifiedDone"]'));
  await pointer("pointerout");
  assert.deepEqual(sections(), ["# active", "New", "Second", "# finished", "First"]);
});

it("keeps two runs of one person apart while the pointer is in the list", async () => {
  const session = (index: number) => ({ state: "present", itemScope: "session", sessionId: uuid(index) });
  const surfaces = [run(1, "Morrow, Bea", "running", { session: session(701) }), run(2, "Tran, Bao", "running"),
    run(3, "Morrow, Bea", "failed", { itemId: uuid(1), session: session(702) })];
  await render(surfaces);
  const before = ["# active", "Morrow, Bea", "Tran, Bao", "# failed", "Morrow, Bea"];
  assert.deepEqual(sections(), before);
  await pointer("pointerover");
  assert.deepEqual(sections(), before);
});

it("keeps every run once when the sort changes while the pointer is in the list", async () => {
  const surfaces = [run(1, "First", "running"), run(2, "Second", "failed"), run(3, "Third", "done")];
  const grouped = ["# active", "First", "# failed", "Second", "# finished", "Third"];
  await render(surfaces);
  await pointer("pointerover");
  await render(surfaces, { listing: { sort: "newest", group: "none" } });
  assert.deepEqual(sections(), ["First", "Second", "Third"]);
  await pointer("pointerout");
  await pointer("pointerover");
  await render(surfaces);
  assert.deepEqual(sections(), grouped);
});

it.each([
  ["needs a review", "done", "awaiting-approval"],
  ["has an unclear save", "done", "blocked"],
  ["failed", "failed", "failed"],
])("shows a folded Done group that now %s while the pointer is in the list", async (_name, status, person) => {
  const others = [run(1, "Running", "running"), ...Array.from({ length: 9 }, (_, index) => run(index + 20, `Done ${String(index)}`, "done"))];
  await render([...others, ...group(60, "August", "done", [["One", "done"], ["Two", "done"]])]);
  assert.ok(!sections().includes("August"));
  await pointer("pointerover");
  await render([...others, ...group(60, "August", status, [["One", "done"], ["Two", person]])]);
  assert.deepEqual(sections(), ["# active", "Running", "# finished", "Done 0", "Done 1", "Done 2", "Done 3", "Done 4", "August"]);
  assert.equal(host.querySelector("[data-queue-fold]")?.textContent, "Show 4 more");
});

const MOVED = [run(1, "First", "done"), run(2, "Second", "running")];
const HELD = ["# active", "First", "Second"];
const PLACED = ["# active", "Second", "# finished", "First"];

async function holdFirst(): Promise<void> {
  await render([run(1, "First", "running"), run(2, "Second", "running")]);
  await pointer("pointerover");
  await render(MOVED);
  assert.deepEqual(sections(), HELD);
}

it("ends the kept places when the window loses focus", async () => {
  await holdFirst();
  await act(async () => window.dispatchEvent(new Event("blur")));
  assert.deepEqual(sections(), PLACED);
  await render(MOVED);
  assert.deepEqual(sections(), PLACED);
});

const LISTINGS: readonly (readonly [string, Listing])[] = [
  ["order", { order: "oldest" }],
  ["filter", { filter: { kind: "needsYou" } }],
  ["day, workflow or a list navigation key", { scope: "next" }],
];

it.each(LISTINGS)("ends the kept places on a change of the %s", async (_name, listing) => {
  await holdFirst();
  await render(MOVED, { listing: { sortNowIso: NOW, ...listing } });
  assert.deepEqual(sections(), PLACED);
});
