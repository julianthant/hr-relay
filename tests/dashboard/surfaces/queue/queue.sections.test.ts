// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it } from "vitest";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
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
    resolvedInstances: [], dryRun: false, priority: "interactive", runNumber: { state: "present", value: index + 1 }, session: absent("No session"), linkedRuns: [], facts: absent("No result"),
    startedAt: new Date(Date.parse(NOW) - index * 60_000).toISOString(), updatedAt: NOW, endedAt: ENDED.has(status) ? { state: "present", value: NOW } : absent("Not ended"),
    operatorWait: { state: "absent" }, gateOpenedAt: absent("No gate"), displayName: absent("Not renamed"), title, subtitle: absent("No subtitle"), status,
    liveMessage: absent("No message"), warnings: absent("No warnings"), pipeline: [], panelKind: "run", availableSections: ["logs"], actions: [], rowRevision: 1, surfaceKind: "single", ...extra,
  });
}

function parentRun(index: number, title: string, status: string, label = "Sections fixture") {
  return { runId: uuid(index), visibility: "linked", workflowId: "sections-fixture", label, partitionDay: "2026-08-03", panelKind: "group", status, title };
}

function group(index: number, title: string, status: string, people: readonly (readonly [string, string])[]): readonly QueueSurfaceWire[] {
  const parent = { ...parentRun(index, title, status), visibility: "inline" };
  const members = people.map(([name, state], offset) => run(index + offset + 1, name, state, { parent }));
  const count = (state: string) => people.filter(person => person[1] === state).length;
  return [run(index, title, status, {
    surfaceKind: "operation", memberRunIds: members.map(member => member.runId),
    memberRollup: { total: people.length, terminal: people.filter(person => ENDED.has(person[1])).length, failed: count("failed") },
    memberPreview: absent("No preview"),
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
    run(5, "Queued", "queued"), run(6, "Running", "running"), run(7, "Unclear", "blocked"), run(8, "Review", "awaiting-approval")]);
  assert.deepEqual(sections(), ["# attention", "Unclear", "Review", "# active", "Running", "# queued", "Queued",
    "# failed", "Interrupted", "Failed", "# finished", "Done", "# cancelled", "Cancelled"]);
  await render([run(2, "Done", "done")]);
  assert.deepEqual(sections(), ["# finished", "Done"]);
});

const people = () => [...host.querySelectorAll("tbody tr")].map(row => row.textContent);

it("shows an unclear save while its ended group is folded and past the first five when it is open", async () => {
  const failed = Array.from({ length: 7 }, (_, index) => [`Failed ${String(index)}`, "failed"] as const);
  const surfaces = group(10, "August", "failed", [...failed, ["Unclear Person", "blocked"]]);
  await render(surfaces);
  assert.equal(sections()[0], "# attention");
  assert.deepEqual(people(), ["Unclear PersonUnclear save"]);
  assert.match(host.querySelector("[data-queue-line]")?.textContent ?? "", /1 person to check/u);
  await act(async () => root.render(null));
  const [parent] = surfaces;
  assert.ok(parent);
  await render(surfaces, undefined, [queueItemKey(parent)]);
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
  await render([run(1, "Running", "running"), ...done, ...group(40, "Ended group", "done", [["One", "done"], ["Two", "blocked"]])]);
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
  const surfaces = [run(1, "Newest running", "running"), ...group(20, "Group with an unclear save", "running", [["Unclear", "blocked"], ["Fine", "running"]])];
  await render(surfaces);
  assert.deepEqual(sections(), ["# attention", "Group with an unclear save", "# active", "Newest running"]);
  assert.deepEqual(visibleQueueKeys(surfaces).filter(key => [uuid(1), uuid(20)].includes(key)), [uuid(20), uuid(1)]);
});

it.each([
  ["queued", "running", "active", "running"],
  ["queued", "failed", "failed", "failed"],
  ["running", "failed", "failed", "failed"],
  ["done", "failed", "failed", "failed"],
  ["queued", "interrupted", "failed", "interrupted"],
  ["queued", "done", "queued", "queued"],
  ["cancelled", "failed", "cancelled", "cancelled"],
])("shows a %s group whose only person is %s under %s", async (status, person, band, mark) => {
  await render(group(10, "Contact form", status, [["Avery", person]]));
  assert.deepEqual(sections(), [`# ${band}`, "Avery"]);
  assert.equal(host.querySelector("[data-queue-mark]")?.getAttribute("data-queue-mark"), mark);
});

it("says why the only person of a group failed", async () => {
  const [parent, person] = group(10, "Contact form", "queued", [["Avery", "failed"]]);
  assert.ok(parent && person);
  await render([parent, QueueSurfaceWireSchema.parse({ ...person, liveMessage: { state: "present", value: "The page did not load." } })]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "The page did not load.");
});

it("lists a queued group under Running while one of its people runs", async () => {
  await render(group(10, "Week 31", "queued", [["Ann", "done"], ["Ben", "running"]]));
  assert.deepEqual(sections(), ["# active", "Week 31"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 of 2 done");
});

it("opens the group's own run from the row of its only person, and that person's run from the link", async () => {
  const surfaces = group(10, "Contact form", "done", [["Avery", "done"]]);
  const opened: string[] = [];
  await act(async () => root.render(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId: uuid(10), nowIso: NOW, openWells: new Set<string>() },
    workflowLabelOf: () => "I-9 Lookup", handlers: { onSelect: id => { opened.push(id); } },
  })));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-queue-open]")?.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-queue-links] button[title="Open I-9 Lookup"]')?.click());
  assert.deepEqual(opened, [uuid(10), uuid(11)]);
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

it.each([
  ["a pause that can be resumed", { state: "paused", expectedVersion: 1, command: "resume" }, "Pause recorded. Resume to continue.", "Paused"],
  ["a pause that waits for retries", { state: "paused", expectedVersion: 1 }, "Retried members are still running. Resume when they finish.",
    "Paused · Retried members are still running. Resume when they finish."],
  ["a pause that is not recorded yet", { state: "pause-pending", expectedVersion: 1, command: "resume" }, "Restarts this step on Resume", "Pausing · Restarts this step on Resume"],
] as const)("says no more than needed on %s", async (_name, pauseControl, message, line) => {
  await render([run(1, "Ann", "running", { pauseControl, liveMessage: { state: "present", value: message } })]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, line);
});

it("shows the outcome handed to a run and opens its linked run without selecting it first", async () => {
  const linked = { runId: uuid(90), workflowId: "sections-fixture", label: "Review", partitionDay: "2026-08-03", status: "awaiting-approval", panelKind: "review" };
  const opened: string[] = [];
  await act(async () => root.render(createElement(QueuePanel, {
    surfaces: [run(1, "Ann", "done", { linkedRuns: [linked] })], outcomes: new Map([[uuid(1), { label: "Not found", tone: "neutral" as const }]]),
    panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>() }, workflowLabelOf: () => "Sections fixture",
    handlers: { onSelect: id => { opened.push(`select ${id}`); }, onOpenLinked: link => { opened.push(`link ${link.runId}`); } },
  })));
  assert.match(host.querySelector("[data-queue-line]")?.textContent ?? "", /Not found/u);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-demo-row-link]")?.click());
  assert.deepEqual(opened, [`link ${uuid(90)}`]);
});

const shape = () => [...host.querySelectorAll("[data-queue-body]")].map(body => [...body.children].map(line => line.children.length > 0));
const footers = () => host.querySelectorAll("[data-queue-row-footer]").length;

it.each([
  ["its result", { facts: { state: "present", value: [{ label: "EID", value: "Sample" }] } }, /EID: Sample/u],
  ["who started it", { startedBy: { kind: "assistant", readOnly: true } }, /Started by the assistant/u],
  ["its parent run", { parent: parentRun(90, "August", "running", "Review") }, /Review · running/u],
] as const)("puts %s on the line a run already has when it is selected", async (_name, extra, text) => {
  const surfaces = [run(1, "Ann", "queued", extra), run(2, "Ben", "running")];
  await render(surfaces);
  const [before, lines] = [shape(), footers()];
  assert.doesNotMatch(host.textContent ?? "", text);
  await render(surfaces, uuid(1));
  assert.match(host.querySelector("[data-selected] [data-queue-row-footer]")?.textContent ?? "", text);
  assert.deepEqual([shape(), footers()], [before, lines]);
});

const press = (selector: string) => act(async () => {
  host.querySelector(selector)?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
});

it("keeps the rows a selection held open until the pointer leaves the list", async () => {
  const done = Array.from({ length: 9 }, (_, index) => run(index + 20, `Done ${String(index)}`, "done"));
  const surfaces = [run(1, "Running", "running"), ...done];
  await render(surfaces, uuid(28));
  await pointer("pointerover");
  await press(`[data-demo-row-id="${uuid(1)}"]`);
  await render(surfaces, uuid(1));
  assert.ok(sections().includes("Done 8"));
  await pointer("pointerout");
  assert.ok(!sections().includes("Done 8"));
});

it("keeps the person of a folded group in view until its group is folded or the pointer leaves", async () => {
  const surfaces = [run(1, "Running", "running"), ...group(10, "Week 31", "done", [["Ann", "done"], ["Ben", "done"]])];
  await render(surfaces, uuid(11));
  assert.deepEqual(people(), ["Ann"]);
  await pointer("pointerover");
  await press(`[data-demo-row-id="${uuid(1)}"]`);
  await render(surfaces, uuid(1));
  assert.deepEqual(people(), ["Ann"]);
  await press("[data-queue-chevron]");
  assert.deepEqual(people(), []);
});

type Person = Readonly<{ title: string; status?: string; statusLabel?: string; saveLabel?: string; filing?: string }>;

function filingGroup(status: string, people: readonly Person[], extra: Record<string, unknown> = {}): QueueSurfaceWire {
  const [parent] = group(10, "Contact form", status, people.map(person => [person.title, person.status ?? "done"] as const));
  assert.ok(parent && parent.surfaceKind === "operation");
  const members = people.map((person, index) => {
    const own = person.status ?? "done";
    const child = { partitionDay: "2026-08-03", panelKind: "member", section: "logs", runId: uuid(11 + index), workflowId: "sections-fixture", label: "Contacts", status: own };
    return { kind: "record", record: { runId: uuid(10), recordId: `${"a".repeat(64)}#emergency-contact#${String(index + 1)}` }, title: person.title,
      status: own, statusLabel: person.statusLabel ?? "Saved", childRunIds: [child.runId], target: child,
      ...(person.filing === undefined ? {} : { filing: { state: person.filing, saveLabel: person.saveLabel ?? "Saved",
        current: { ...child, workflowId: "onbase", label: "OnBase Emergency Contact", status: "done", attempt: 1, version: 1 } } }) };
  });
  return QueueSurfaceWireSchema.parse({ ...parent, recordMembers: { runIds: parent.memberRunIds, members }, ...extra });
}

const openedRuns: string[] = [];
const renderFiling = (surface: QueueSurfaceWire, wells: readonly string[] = []) => act(async () => root.render(createElement(QueuePanel, {
  surfaces: [surface], panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>(wells), panelWorkflowId: "sections-fixture" },
  handlers: { onSelect: () => undefined, onToggleWell: () => undefined, onOpenMember: member => { openedRuns.push(member.target.runId); } }, workflowLabelOf: () => "Sections fixture",
})));
const wordOf = (title: string) => [...host.querySelectorAll("tbody tr")].find(row => row.textContent?.startsWith(title))?.querySelector("[data-queue-member-word]")?.textContent;
const markOf = () => host.querySelector("[data-queue-mark]")?.getAttribute("data-queue-mark");

it("states a one-person group with a failed OnBase filing once and never as done", async () => {
  await renderFiling(filingGroup("done", [{ title: "Avery", filing: "failed" }]));
  assert.deepEqual(sections(), ["# failed", "Avery"]);
  assert.equal(markOf(), "failed");
  assert.equal(host.querySelector("[data-queue-solo-filing]")?.textContent, "Saved, OnBase failed");
  assert.match(host.querySelector("[data-queue-open]")?.getAttribute("aria-label") ?? "", / — failed$/u);
  const link = host.querySelector<HTMLButtonElement>('[data-queue-solo-filing] button[aria-label^="Saved, OnBase failed for Avery"]');
  assert.ok(link);
  await act(async () => link.click());
  assert.deepEqual(openedRuns.splice(0), [uuid(11)]);
});

it("counts, orders and names the people of a group by the one status of Save and filing", async () => {
  const surface = filingGroup("running", [{ title: "Filed", filing: "filed" }, { title: "Stopped", filing: "cancelled" }, { title: "Waiting", filing: "queued" },
    { title: "Failed", filing: "failed" }, { title: "Unclear import", filing: "verification" }]);
  await renderFiling(surface);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 people to check · 1 of 5 done · 1 failed");
  await renderFiling(surface, [queueItemKey(surface)]);
  const names = [...host.querySelectorAll("tbody tr")].map(row => row.querySelector("button")?.textContent);
  assert.deepEqual(names, ["Failed", "Stopped", "Unclear import", "Waiting", "Filed"]);
  assert.equal(wordOf("Failed"), "Saved, OnBase failed");
  assert.equal(wordOf("Stopped"), "Saved, OnBase stopped");
  assert.equal(wordOf("Unclear import"), "Saved, check OnBase");
  assert.equal(wordOf("Waiting"), "Waiting for OnBase");
  assert.equal(wordOf("Filed"), undefined);
  assert.ok(host.querySelector('tbody button[aria-label^="Saved for Filed. Open OnBase attempt 1"]'));
});

it("keeps the words Unclear save and Write parked for a Save that is not proved", async () => {
  await renderFiling(filingGroup("done", [{ title: "Ann", filing: "verification" }, { title: "Ben", filing: "filed" }]));
  assert.equal(sections()[0], "# attention");
  assert.equal(markOf(), "waiting");
  assert.equal(wordOf("Ann"), "Saved, check OnBase");
  assert.doesNotMatch(host.textContent ?? "", /Unclear save|Write parked/u);
  await renderFiling(filingGroup("done", [{ title: "Ann", status: "blocked", statusLabel: "Blocked" }, { title: "Ben", filing: "filed" }]));
  assert.equal(markOf(), "parked");
  assert.equal(wordOf("Ann"), "Unclear save");
});

it.each([
  ["failed", "failed", "1 failed · "],
  ["retrying", "active", ""],
  ["retry-queued", "queued", ""],
])("does not list a finished group with a %s filing under Done", async (filing, band, failed) => {
  const outcome = { label: "Done with a filing exception", tone: "warning" };
  await renderFiling(filingGroup("done", [{ title: "Ann", filing }, { title: "Ben", filing: "filed" }], { outcome }));
  assert.deepEqual(sections(), [`# ${band}`, "Contact form"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, `1 of 2 done · ${failed}Done with a filing exception`);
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
