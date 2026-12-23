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
  surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId, nowIso: NOW, openWells: new Set<string>(wells), panelWorkflowId: "sections-fixture" },
  handlers: { onSelect: () => undefined, onToggleWell: () => undefined }, actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture",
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

const cancel = { key: "cancel", label: "Cancel run", intent: "destructive", placement: ["footer"], kind: "command", command: "cancel", expectedVersion: 1 };

function lookupBatch(): readonly QueueSurfaceWire[] {
  const session = { state: "present", itemScope: "workflow", sessionId: uuid(700),
    presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: NOW } };
  return [run(1, "Ann", "running", { session, actions: [cancel] }), run(2, "Ben", "done", { session, endedAt: absent("No recorded end") })];
}

it("gives the selected person of a Lookup batch their own actions on the batch row", async () => {
  await render(lookupBatch());
  assert.equal(host.querySelector("[data-queue-member-actions]")?.getAttribute("aria-label"), "Person actions — no person selected");
  assert.equal(host.querySelectorAll("[data-queue-member-actions] button").length, 0);
  await render(lookupBatch(), uuid(1));
  const actions = host.querySelector("[data-queue-member-actions]");
  assert.equal(actions?.getAttribute("aria-label"), "Actions for Ann, attempt 1");
  assert.ok(actions?.querySelector('button[aria-label^="Cancel run"]'));
});

it("counts the people of a batch and keeps the count apart from what went wrong", async () => {
  await render(group(10, "Week 31", "failed", [["Ann", "done"], ["Ben", "failed"], ["Cy", "cancelled"]]));
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "1 of 3 done");
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 of 3 done · 1 failed · 1 cancelled");
  const [unloaded] = group(10, "Week 31", "failed", [["Ann", "done"], ["Ben", "failed"], ["Cy", "cancelled"]]);
  assert.ok(unloaded);
  await render([unloaded]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 finished · 1 failed");
});

it("shows the outcome handed to a run and opens its linked run without selecting it first", async () => {
  const linked = { runId: uuid(90), workflowId: "sections-fixture", label: "Review", partitionDay: "2026-08-03", status: "awaiting-approval", panelKind: "review" };
  const opened: string[] = [];
  await act(async () => root.render(createElement(QueuePanel, {
    surfaces: [run(1, "Ann", "done", { linkedRuns: [linked] })], outcomes: new Map([[uuid(1), { label: "Not found", tone: "neutral" }]]),
    panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>() }, workflowLabelOf: () => "Sections fixture",
    handlers: { onSelect: id => { opened.push(`select ${id}`); }, onOpenLinked: link => { opened.push(`link ${link.runId}`); } },
  })));
  assert.match(host.querySelector("[data-queue-line]")?.textContent ?? "", /Not found/u);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-demo-row-link]")?.click());
  assert.deepEqual(opened, [`link ${uuid(90)}`]);
});

it("keeps a failed OnBase filing in view on a group of one record", async () => {
  const [parent] = group(10, "Contact form", "done", [["Avery", "done"]]);
  assert.ok(parent);
  const child = { partitionDay: "2026-08-03", panelKind: "member", section: "logs", runId: uuid(11), workflowId: "sections-fixture", label: "Contacts", status: "done" };
  const recordId = `${"a".repeat(64)}#emergency-contact#1`;
  const member = { kind: "record", record: { runId: uuid(10), recordId }, title: "Avery", status: "done", statusLabel: "Done", childRunIds: [uuid(11)], target: child,
    filing: { state: "failed", saveLabel: "Saved", current: { ...child, workflowId: "onbase", label: "OnBase Emergency Contact", status: "failed", attempt: 1, version: 1 } } };
  await render([QueueSurfaceWireSchema.parse({ ...parent, recordMembers: { runIds: [uuid(11)], members: [member] } })]);
  assert.match(host.querySelector("[data-queue-solo-filing]")?.textContent ?? "", /Saved/u);
  assert.ok(host.querySelector('[data-queue-solo-filing] button[aria-label*="for Avery"]'));
  assert.ok(host.querySelector(`[data-queue-record-id="${recordId}"]`));
});

it("keeps the reason and the warnings of a group beside its count", async () => {
  const [failed, ...people] = group(10, "Week 31", "failed", [["Ann", "done"], ["Ben", "failed"]]);
  await render([QueueSurfaceWireSchema.parse({ ...failed, liveMessage: { state: "present", value: "The page did not load." } }), ...people]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 of 2 done · 1 failed · The page did not load.");
  const [warned, ...others] = group(20, "Week 32", "partial", [["Cy", "done"], ["Di", "done"]]);
  await render([QueueSurfaceWireSchema.parse({ ...warned, warnings: { state: "present", count: 2, first: "Check the dates" } }), ...others]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 of 2 done · 2 warnings: Check the dates");
});

it("marks a run that waits for Duo as waiting while its worker still runs", async () => {
  await render([run(1, "Ann", "running", { operatorWait: { state: "present", kind: "duo", system: "ucpath", since: NOW } })]);
  assert.equal(host.querySelector("[data-queue-mark]")?.getAttribute("data-queue-mark"), "waiting");
  assert.equal(host.querySelector("[data-queue-mark]")?.textContent, "Needs Duo");
});
