// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it } from "vitest";
import { filterQueueSurfaces } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { absent, group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, show, render, sections, people, pointer } = queueSectionsHost();
const LOOKUP = { state: "present", itemScope: "workflow", sessionId: uuid(700), presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: NOW } };

it("puts every state under one heading, in the fixed order, and leaves out empty headings", async () => {
  await render([run(1, "Cancelled", "cancelled"), run(2, "Done", "done"), run(3, "Interrupted", "interrupted"), run(4, "Failed", "failed"),
    run(5, "Queued", "queued"), run(6, "Running", "running"), run(7, "Unclear", "blocked"), run(8, "Review", "awaiting-approval")]);
  assert.deepEqual(sections(), ["# attention", "Unclear", "Review", "# active", "Running", "# queued", "Queued",
    "# failed", "Interrupted", "Failed", "# finished", "Done", "# cancelled", "Cancelled"]);
  await render([run(2, "Done", "done")]);
  assert.deepEqual(sections(), ["# finished", "Done"]);
});

it("shows an unclear save while its ended group is folded and past the first five when it is open", async () => {
  const failed = Array.from({ length: 7 }, (_, index) => [`Failed ${String(index)}`, "failed"] as const);
  const surfaces = group(10, "August", "failed", [...failed, ["Unclear Person", "blocked"]]);
  await render(surfaces);
  assert.equal(sections()[0], "# attention");
  assert.deepEqual(people(), ["Unclear PersonUnclear save"]);
  assert.match(host.querySelector("[data-queue-line]")?.textContent ?? "", /1 person to check/u);
  await show(null);
  const [parent] = surfaces;
  assert.ok(parent);
  await render(surfaces, { wells: [queueItemKey(parent)] });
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
  await render([run(1, "Running", "running"), ...done], { selectedRunId: uuid(28) });
  assert.ok(sections().includes("Done 8"));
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

it("keeps the count of a one-person group beside why the person failed", async () => {
  const [parent, person] = group(10, "Contact form", "queued", [["Avery", "failed"]]);
  assert.ok(parent && person);
  await render([parent, QueueSurfaceWireSchema.parse({ ...person, cardLine: "Expected page not shown", liveMessage: { state: "present", value: "The page did not load." } })]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 of 1 ended · Expected page not shown");
  await render(group(10, "Contact form", "running", [["Avery", "blocked"]]));
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 person to check · 0 of 1 done");
});

it("lists a queued group under Running while one of its people runs", async () => {
  await render(group(10, "Week 31", "queued", [["Ann", "done"], ["Ben", "running"]]));
  assert.deepEqual(sections(), ["# active", "Week 31"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "1 of 2 done");
});

it("treats the people of a queued group that already works as those of a running group", async () => {
  const surfaces = group(10, "Week 31", "queued", [["Eve", "done"], ["Fox", "failed"], ["Gus", "queued"], ["Hal", "running"]]);
  const [parent] = surfaces;
  assert.ok(parent);
  await render(surfaces);
  assert.deepEqual(people(), ["FoxFailed"]);
  await render(surfaces, { wells: [queueItemKey(parent)] });
  assert.deepEqual(["Eve", "Fox", "Gus", "Hal"].map(wordOf), [undefined, "Failed", "Queued", "Running"]);
});

const PAUSED = { pauseControl: { state: "paused", expectedVersion: 1, command: "resume" } };
const pausedMark = () => host.querySelector("[data-queue-mark]")?.textContent;

it("lists a paused run and a paused Lookup batch under Waiting to run", async () => {
  await render([run(1, "Ann", "running", PAUSED)]);
  assert.deepEqual([...sections(), pausedMark()], ["# queued", "Ann", "Paused"]);
  await render([run(1, "Ann", "running", { ...PAUSED, session: LOOKUP }), run(2, "Ben", "queued", { session: LOOKUP }), run(3, "Cy", "done", { session: LOOKUP })]);
  assert.deepEqual([...sections(), pausedMark()], ["# queued", "Sections fixture", "Paused"]);
  await render([run(1, "Ann", "running", { ...PAUSED, session: LOOKUP }), run(2, "Ben", "running", { session: LOOKUP })]);
  assert.deepEqual([...sections(), pausedMark()], ["# active", "Sections fixture", "Running"]);
});

it("names the row of a one-person group after the person it shows", async () => {
  await render(group(10, "Contact form 14", "done", [["Morrow, Bea", "done"]]));
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-label"), "Morrow, Bea — done");
});

it("draws every Done run and no fold line while a filter is on", async () => {
  const done = Array.from({ length: 9 }, (_, index) => run(index + 20, `Done ${String(index)}`, "done"));
  const surfaces = [run(1, "Running", "running"), ...done];
  await render(surfaces);
  assert.equal(host.querySelector("[data-queue-fold]")?.textContent, "Show 4 more");
  await render(surfaces, { listing: { filter: { kind: "status", word: "done" } } });
  assert.equal(sections().filter(title => title.startsWith("Done ")).length, 9);
  assert.equal(host.querySelector("[data-queue-fold]") === null, true);
});

it("opens the group's own run from the row of its only person, and that person's run from the link", async () => {
  const surfaces = group(10, "Contact form", "done", [["Avery", "done"]]);
  const opened: string[] = [];
  await show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId: uuid(10), nowIso: NOW, openWells: new Set<string>() },
    workflowLabelOf: () => "I-9 Lookup", handlers: { onSelect: id => { opened.push(id); } },
  }));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-queue-open]")?.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-demo-row-link][aria-label="Open I-9 Lookup run, done"]')?.click());
  assert.deepEqual(opened, [uuid(10), uuid(11)]);
});

const cancel = { key: "cancel", label: "Cancel run", intent: "destructive", placement: ["footer"], kind: "command", command: "cancel", expectedVersion: 1 };

function lookupBatch(): readonly QueueSurfaceWire[] {
  return [run(1, "Ann", "running", { session: LOOKUP, actions: [cancel] }), run(2, "Ben", "done", { session: LOOKUP, endedAt: absent("No recorded end") })];
}

it("gives the selected person of a Lookup batch their own actions on their own line", async () => {
  await render(lookupBatch());
  assert.equal(host.querySelectorAll("[data-queue-row-actions]").length, 0);
  await render(lookupBatch(), { selectedRunId: uuid(1) });
  assert.equal(host.querySelectorAll("[data-queue-row-actions]").length, 1);
  const actions = host.querySelector(`tr[data-demo-row-id="${uuid(1)}"] [data-queue-row-actions]`);
  assert.equal(actions?.getAttribute("aria-label"), "Actions for Ann");
  assert.ok(actions?.querySelector('button[aria-label^="Cancel run"]'));
});

it("counts the people of a batch and keeps the count apart from what went wrong", async () => {
  await render(group(10, "Week 31", "failed", [["Ann", "done"], ["Ben", "failed"], ["Cy", "cancelled"]]));
  assert.equal(host.querySelector("[data-queue-member-count]")?.textContent, "3 of 3 ended");
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 ended · 1 failed · 1 cancelled");
  const [unloaded] = group(10, "Week 31", "failed", [["Ann", "done"], ["Ben", "failed"], ["Cy", "cancelled"]]);
  assert.ok(unloaded);
  await render([unloaded]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "3 of 3 ended · 1 failed");
});

it.each([
  ["a pause that can be resumed", { state: "paused", expectedVersion: 1, command: "resume" }, "Pause recorded. Resume to continue.", "Paused"],
  ["a pause that waits for retries", { state: "paused", expectedVersion: 1 }, "Retried members are still running. Resume when they finish.",
    "Paused · Retried people still run"],
  ["a pause that is not recorded yet", { state: "pause-pending", expectedVersion: 1, command: "resume" }, "Restarts this step on Resume", "Pausing · Restarts this step on Resume"],
] as const)("says no more than needed on %s", async (_name, pauseControl, message, line) => {
  await render([run(1, "Ann", "running", { pauseControl, liveMessage: { state: "present", value: message } })]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, line);
});

it("shows the outcome handed to a run and opens its linked run without selecting it first", async () => {
  const linked = { runId: uuid(90), workflowId: "sections-fixture", label: "Review", partitionDay: "2026-08-03", status: "awaiting-approval", panelKind: "review" };
  const opened: string[] = [];
  await show(createElement(QueuePanel, {
    surfaces: [run(1, "Ann", "done", { linkedRuns: [linked] })], outcomes: new Map([[uuid(1), { label: "Not found", tone: "neutral" as const }]]),
    panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>() }, workflowLabelOf: () => "Sections fixture",
    handlers: { onSelect: id => { opened.push(`select ${id}`); }, onOpenLinked: link => { opened.push(`link ${link.runId}`); } },
  }));
  assert.match(host.querySelector("[data-queue-line]")?.textContent ?? "", /Not found/u);
  const icon = host.querySelector<HTMLButtonElement>("[data-demo-row-title] + [data-demo-row-link]");
  assert.equal(icon?.getAttribute("aria-label"), "Open Review run, review");
  assert.equal(icon?.textContent, "");
  await act(async () => icon?.click());
  assert.deepEqual(opened, [`link ${uuid(90)}`]);
});

const shape = () => [...host.querySelectorAll("[data-queue-body]")].map(body => [...body.children].map(line => line.children.length > 0));
const footers = () => host.querySelectorAll("[data-queue-text]").length;

it.each([
  ["its result", { facts: { state: "present", value: [{ label: "EID", value: "10000001" }] } }, /EID 10000001/u],
  ["who started it", { startedBy: { kind: "assistant", readOnly: true } }, /Started by the assistant/u],
] as const)("shows %s on the card, and selecting the run changes no line of it", async (_name, extra, text) => {
  const surfaces = [run(1, "Ann", "queued", extra), run(2, "Ben", "running")];
  await render(surfaces);
  const [before, lines, words] = [shape(), footers(), host.textContent];
  assert.match(host.querySelector(`[data-demo-row-id="${uuid(1)}"]`)?.textContent ?? "", text);
  await render(surfaces, { selectedRunId: uuid(1) });
  assert.ok(host.querySelector("[data-selected]"));
  assert.deepEqual([shape(), footers(), host.textContent], [before, lines, words]);
});

const press = (selector: string) => act(async () => {
  host.querySelector(selector)?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
});

it("keeps the rows a selection held open until the pointer leaves the list", async () => {
  const done = Array.from({ length: 9 }, (_, index) => run(index + 20, `Done ${String(index)}`, "done"));
  const surfaces = [run(1, "Running", "running"), ...done];
  await render(surfaces, { selectedRunId: uuid(28) });
  await pointer("pointerover");
  await press(`[data-demo-row-id="${uuid(1)}"]`);
  await render(surfaces, { selectedRunId: uuid(1) });
  assert.ok(sections().includes("Done 8"));
  await pointer("pointerout");
  assert.ok(!sections().includes("Done 8"));
});

it("keeps the person of a folded group in view until its group is folded or the pointer leaves", async () => {
  const surfaces = [run(1, "Running", "running"), ...group(10, "Week 31", "done", [["Ann", "done"], ["Ben", "done"]])];
  await render(surfaces, { selectedRunId: uuid(11) });
  assert.deepEqual(people(), ["AnnDone"]);
  await pointer("pointerover");
  await press(`[data-demo-row-id="${uuid(1)}"]`);
  await render(surfaces, { selectedRunId: uuid(1) });
  assert.deepEqual(people(), ["AnnDone"]);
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
const renderFiling = (surface: QueueSurfaceWire, wells: readonly string[] = []) => show(createElement(QueuePanel, {
  surfaces: [surface], panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>(wells), panelWorkflowId: "sections-fixture" },
  handlers: { onSelect: () => undefined, onToggleWell: () => undefined, onOpenMember: member => { openedRuns.push(member.target.runId); } }, workflowLabelOf: () => "Sections fixture",
}));
const wordOf = (title: string) => [...host.querySelectorAll("tbody tr")].find(row => row.textContent?.startsWith(title))?.querySelector("[data-queue-member-word]")?.textContent;
const markOf = () => host.querySelector("[data-queue-mark]")?.getAttribute("data-queue-mark");

it("states a one-person group with a failed OnBase filing once and never as done", async () => {
  await renderFiling(filingGroup("done", [{ title: "Avery", filing: "failed" }]));
  assert.deepEqual(sections(), ["# failed", "Avery"]);
  assert.equal(markOf(), "failed");
  assert.equal(host.querySelector("[data-queue-text]")?.firstElementChild?.textContent, "Failed");
  assert.doesNotMatch(host.textContent ?? "", /OnBase|Saved/u);
  assert.match(host.querySelector("[data-queue-open]")?.getAttribute("aria-label") ?? "", / — failed$/u);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-queue-open]")?.click());
  assert.deepEqual(openedRuns.splice(0), [uuid(11)]);
});

it("counts, orders and names the people of a group by the one status of Save and filing", async () => {
  const surface = filingGroup("running", [{ title: "Filed", filing: "filed" }, { title: "Stopped", filing: "cancelled" }, { title: "Waiting", filing: "queued" },
    { title: "Failed", filing: "failed" }, { title: "Unclear import", filing: "verification" }]);
  await renderFiling(surface);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 people to check · 2 of 5 ended · 1 failed");
  await renderFiling(surface, [queueItemKey(surface)]);
  const names = [...host.querySelectorAll("tbody tr")].map(row => row.querySelector("button")?.textContent);
  assert.deepEqual(names, ["Failed", "Stopped", "Unclear import", "Waiting", "Filed"]);
  assert.equal(wordOf("Failed"), "Failed");
  assert.equal(wordOf("Stopped"), "Stopped");
  assert.equal(wordOf("Unclear import"), "Needs review");
  assert.equal(wordOf("Waiting"), "Waiting");
  assert.equal(wordOf("Filed"), "Saved");
  assert.doesNotMatch(host.innerHTML, /OnBase/u);
});

it("keeps the words Unclear save and Write parked for a Save that is not proved", async () => {
  await renderFiling(filingGroup("done", [{ title: "Ann", filing: "verification" }, { title: "Ben", filing: "filed" }]));
  assert.equal(sections()[0], "# attention");
  assert.equal(markOf(), "waiting");
  assert.equal(wordOf("Ann"), "Needs review");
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
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, `${failed ? "2 of 2 ended" : "1 of 2 done"} · ${failed}Done with a filing exception`);
});

it.each([
  ["retrying", "active"],
  ["retry-queued", "queued"],
])("keeps a group out of Failed while another filing is %s", async (filing, band) => {
  await renderFiling(filingGroup("done", [{ title: "Ann", filing: "failed" }, { title: "Ben", filing }, { title: "Cy", filing: "filed" }]));
  assert.deepEqual(sections(), [`# ${band}`, "Contact form"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 of 3 ended · 1 failed");
});

it.each([
  ["done", "failed", "failed", "2 of 2 ended · 1 failed"],
  ["done", "interrupted", "failed", "2 of 2 ended · 1 interrupted"],
  ["done", "running", "active", "1 of 2 done"],
  ["done", "queued", "queued", "1 of 2 done"],
  ["partial", "failed", "failed", "2 of 2 ended · 1 failed"],
  ["failed", "running", "active", "1 of 2 done"],
  ["interrupted", "queued", "queued", "1 of 2 done"],
  ["running", "failed", "active", "2 of 2 ended · 1 failed"],
  ["queued", "failed", "queued", "2 of 2 ended · 1 failed"],
  ["cancelled", "failed", "cancelled", "2 of 2 ended · 1 failed"],
])("places a %s group with a %s person by its people, with and without records", async (status, person, band, line) => {
  await render(group(10, "Contact form", status, [["Ann", person], ["Ben", "done"]]));
  assert.deepEqual(sections(), [`# ${band}`, "Contact form"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, line);
  await renderFiling(filingGroup(status, [{ title: "Ann", status: person, statusLabel: "Reading" }, { title: "Ben", filing: "filed" }]));
  assert.deepEqual(sections(), [`# ${band}`, "Contact form"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, line);
});

it("places a finished group whose people are not loaded by its count of failed people", async () => {
  await render(group(10, "Contact form", "done", [["Ann", "failed"], ["Ben", "done"]]).slice(0, 1));
  assert.deepEqual(sections(), ["# failed", "Contact form"]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 of 2 ended · 1 failed");
});

it.each([
  ["retrying", "active"],
  ["retry-queued", "queued"],
])("keeps a failed group out of Failed while a filing is %s", async (filing, band) => {
  await renderFiling(filingGroup("failed", [{ title: "Ann", status: "failed", statusLabel: "Failed" }, { title: "Ben", filing }]));
  assert.deepEqual(sections(), [`# ${band}`, "Contact form"]);
});

it("leaves a failed group under Failed when a person it never started still says Looking up", async () => {
  const surface = filingGroup("failed", [{ title: "Ann", status: "running", statusLabel: "Looking up" }, { title: "Ben" }]);
  assert.ok(surface.surfaceKind === "operation" && surface.recordMembers);
  const members = surface.recordMembers.members.map(member => ({ ...member, target: { ...member.target, status: "failed" } }));
  await renderFiling(QueueSurfaceWireSchema.parse({ ...surface, recordMembers: { ...surface.recordMembers, members } }));
  assert.deepEqual(sections(), ["# failed", "Contact form"]);
});

it.each([
  ["review", ["needsYou", "awaiting-approval"], "attention"],
  ["verification", ["needsYou", "blocked"], "attention"],
  ["cancelled", ["needsYou", "blocked"], "attention"],
  ["failed", ["needsYou", "failed"], "failed"],
  ["retrying", ["running"], "active"],
] as const)("finds a group whose filing is %s with every filter that names it", async (filing, filters, band) => {
  const waiting = filingGroup("done", [{ title: "Ann", filing }, { title: "Ben", filing: "filed" }]);
  const surfaces = [waiting, run(30, "Other", "done")];
  for (const filter of filters) assert.deepEqual(filterQueueSurfaces(surfaces, [filter]).surfaces, [waiting]);
  assert.deepEqual(filterQueueSurfaces(surfaces, ["queued"]).surfaces, []);
  await render(filterQueueSurfaces(surfaces, [filters[0]]).surfaces, { listing: { filter: { kind: "status", word: "matching" } } });
  assert.deepEqual(sections(), [`# ${band}`, "Contact form"]);
});

it("shows every person who waits for the operator, folded and open, behind any number of failed people", async () => {
  const failed = Array.from({ length: 6 }, (_, index) => ({ title: `Failed ${String(index)}`, status: "failed", statusLabel: "Failed" }));
  const surface = filingGroup("running", [...failed, { title: "Ann", status: "awaiting-approval", statusLabel: "Needs review" }, { title: "Ben", filing: "verification" }]);
  for (const wells of [[], [queueItemKey(surface)]]) {
    await renderFiling(surface, wells);
    assert.equal(sections()[0], "# attention");
    assert.deepEqual(["Ann", "Ben"].map(wordOf), ["Needs you", "Needs review"]);
    assert.equal(people().filter(text => text?.startsWith("Failed")).length, 5);
  }
});

it("keeps the reason and the warnings of a group beside its count", async () => {
  const [failed, ...people] = group(10, "Week 31", "failed", [["Ann", "done"], ["Ben", "failed"]]);
  await render([QueueSurfaceWireSchema.parse({ ...failed, cardLine: "Expected page not shown", liveMessage: { state: "present", value: "The page did not load." } }), ...people]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Expected page not shown · 2 of 2 ended · 1 failed");
  const [warned, ...others] = group(20, "Week 32", "partial", [["Cy", "done"], ["Di", "done"]]);
  await render([QueueSurfaceWireSchema.parse({ ...warned, warnings: { state: "present", count: 2, first: "Check the dates" } }), ...others]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "2 of 2 done · 2 warnings: Check the dates");
});

it("marks a run that waits for Duo as waiting while its worker still runs", async () => {
  await render([run(1, "Ann", "running", { operatorWait: { state: "present", kind: "duo", system: "ucpath", since: NOW } })]);
  assert.equal(host.querySelector("[data-queue-mark]")?.getAttribute("data-queue-mark"), "waiting");
  assert.equal(host.querySelector("[data-queue-mark]")?.textContent, "Needs Duo");
});
