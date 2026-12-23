// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it } from "vitest";
import { visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const NOW = "2026-08-03T18:00:00.000Z";
const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const absent = (reason: string) => ({ state: "absent", reason });
const ENDED = new Set(["done", "failed", "interrupted", "cancelled", "partial"]);

function run(index: number, title: string, status: string, extra: Record<string, unknown> = {}): QueueSurfaceWire {
  return QueueSurfaceWireSchema.parse({
    runId: uuid(index), itemId: uuid(index), workflowId: "sections-fixture", traceId: `wf-100001-${String(index).padStart(4, "0")}`, attempt: 1, parent: null,
    actorId: "fixture", appVersion: { state: "present", value: "0.1.0" }, descriptorVersion: 1, descriptorHash: "a".repeat(64), configFingerprint: "b".repeat(64),
    resolvedInstances: [], dryRun: false, priority: "interactive", runNumber: { state: "present", value: index }, session: absent("No session"), linkedRuns: [], facts: absent("No result"),
    startedAt: new Date(Date.parse(NOW) - index * 60_000).toISOString(), updatedAt: NOW, endedAt: ENDED.has(status) ? { state: "present", value: NOW } : absent("Not ended"),
    operatorWait: { state: "absent" }, gateOpenedAt: absent("No gate"), displayName: absent("Not renamed"), title, subtitle: absent("No subtitle"), status,
    liveMessage: absent("No message"), warnings: absent("No warnings"), pipeline: [], panelKind: "run", availableSections: ["logs"], actions: [], rowRevision: 1, surfaceKind: "single", ...extra,
  });
}

function group(index: number, title: string, status: string, people: readonly (readonly [string, string])[]): readonly QueueSurfaceWire[] {
  const parent = { runId: uuid(index), workflowId: "sections-fixture", label: "Sections fixture", title, status };
  const members = people.map(([name, state], offset) => run(index + offset + 1, name, state, { parent }));
  const count = (state: string) => people.filter(person => person[1] === state).length;
  return [run(index, title, status, {
    surfaceKind: "operation", memberRunIds: members.map(member => member.runId),
    memberRollup: { total: people.length, terminal: people.filter(person => ENDED.has(person[1])).length, failed: count("failed") },
  }), ...members];
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const render = (surfaces: readonly QueueSurfaceWire[], selectedRunId?: string, wells: readonly string[] = []) => act(async () => root.render(createElement(QueuePanel, {
  surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId, nowIso: NOW, openWells: new Set<string>(wells) },
  handlers: { onSelect: () => undefined, onToggleWell: () => undefined }, workflowLabelOf: () => "Sections fixture",
})));

function sections(): readonly string[] {
  return [...host.querySelectorAll("[data-queue-band], [data-queue-title-head]")]
    .map(node => node instanceof HTMLHeadingElement ? `# ${node.dataset.queueBand}` : node.parentElement?.textContent ?? "");
}

function pointer(type: "pointerover" | "pointerout"): Promise<void> {
  return act(async () => {
    host.querySelector("[data-queue-scroll]")?.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }));
  });
}

it("puts every state under one heading, in the fixed order, and leaves out empty headings", async () => {
  await render([run(1, "Cancelled", "cancelled"), run(2, "Done", "done"), run(3, "Interrupted", "interrupted"), run(4, "Failed", "failed"),
    run(5, "Queued", "queued"), run(6, "Running", "running"), run(7, "Unclear", "parked"), run(8, "Review", "awaiting-approval")]);
  assert.deepEqual(sections(), ["# attention", "Unclear", "Review", "# active", "Running", "# queued", "Queued",
    "# failed", "Interrupted", "Failed", "# finished", "Done", "# cancelled", "Cancelled"]);
  await render([run(2, "Done", "done")]);
  assert.deepEqual(sections(), ["# finished", "Done"]);
});

const people = () => [...host.querySelectorAll("tbody tr")].map(row => row.textContent);

it("shows an unclear save while its ended group is folded and past the first five when it is open", async () => {
  const failed = Array.from({ length: 7 }, (_, index) => [`Failed ${String(index)}`, "failed"] as const);
  const surfaces = group(10, "August", "failed", [...failed, ["Unclear Person", "parked"]]);
  await render(surfaces);
  assert.equal(sections()[0], "# attention");
  assert.deepEqual(people(), ["Unclear PersonUnclear save"]);
  assert.match(host.querySelector("[data-queue-line]")?.textContent ?? "", /1 person to check/u);
  await act(async () => root.render(null));
  const key = String(surfaces[0]?.itemId);
  await render(surfaces, undefined, [key, String(surfaces[0]?.runId)]);
  assert.equal(people().length, 6);
  assert.equal(people().at(-1), "Unclear PersonUnclear save");
  assert.match(host.textContent ?? "", /Show 2 more/u);
});

it("shows only people who need the operator or failed under a folded running group", async () => {
  await render(group(10, "Week 31", "running", [["Ann", "done"], ["Ben", "failed"], ["Cy", "awaiting-approval"], ["Di", "queued"], ["Ed", "running"]]));
  assert.deepEqual(people(), ["BenFailed", "CyNeeds you"]);
  await render(group(10, "Week 31", "done", [["Ann", "done"], ["Ben", "done"]]));
  assert.deepEqual(people(), []);
});

it("folds a long Done section and never folds an unclear save or the selected run away", async () => {
  const done = Array.from({ length: 9 }, (_, index) => run(index + 20, `Done ${String(index)}`, "done"));
  await render([run(1, "Running", "running"), ...done, ...group(40, "Ended group", "done", [["One", "done"], ["Two", "parked"]])]);
  assert.equal(host.querySelector("[data-queue-fold]")?.textContent, "Show 4 more");
  assert.deepEqual(sections().slice(0, 2), ["# attention", "Ended group"]);
  await render([run(1, "Running", "running"), ...done], uuid(28));
  assert.ok(sections().includes("Done 8"));
});

it("keeps runs in their section and place while the pointer is in the list, then sorts them", async () => {
  await render([run(1, "First", "running"), run(2, "Second", "running")]);
  await pointer("pointerover");
  await render([run(1, "First", "done"), run(2, "Second", "running"), run(0, "New", "running")]);
  assert.deepEqual(sections(), ["# active", "First", "Second", "New"]);
  assert.ok(host.querySelector('[data-queue-mark="verifiedDone"]'));
  await pointer("pointerout");
  assert.deepEqual(sections(), ["# active", "New", "Second", "# finished", "First"]);
});

it("moves through the runs by keyboard in the order they are drawn", async () => {
  const surfaces = [run(1, "Newest running", "running"), ...group(20, "Group with an unclear save", "running", [["Unclear", "parked"], ["Fine", "running"]])];
  await render(surfaces);
  assert.deepEqual(sections(), ["# attention", "Group with an unclear save", "# active", "Newest running"]);
  assert.deepEqual(visibleQueueKeys(surfaces).filter(key => [uuid(1), uuid(20)].includes(key)), [uuid(20), uuid(1)]);
});
