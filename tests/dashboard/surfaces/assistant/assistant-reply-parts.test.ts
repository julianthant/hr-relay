import { WORKSHEET_CHECK, WORKSHEET_SCOPE } from '../../../support/helpers/dashboard/smoke/stories/worksheet-check-stories.js';
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterAll, afterEach, it } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { assistantProposalParts } from "../../../../src/backend/assistant/typed-proposals.js";
import { AssistantReplyParts } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import { SESSION_CHIP_STATE, type ReplyProposal } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantProposalOperationSchema, AssistantReplyPartsSchema, AssistantSessionViewSchema,
  type AssistantDataTarget, type AssistantInline, type AssistantReplyPart, type AssistantSessionView } from "../../../../src/models/dashboard/assistant.js";

const environment = await builtinEnvironments.jsdom.setup(globalThis, {});
const { createRoot } = await import("react-dom/client");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });
afterAll(async () => environment.teardown(globalThis));

const ID = "00000000-0000-4000-8000-000000000001";
const AT = "2026-11-26T09:31:00.000Z";
const ATTRIBUTION = ({ kind: "assistant", requestedBy: "local-operator", profileId: ID, conversationId: ID, acceptedMessageId: ID, binding: { kind: "session", actionId: ID } });
const TARGET = { kind: "queue", query: { q: "tracker", scope: "all", facets: {} } } as const;
const TEXT = { label: "Checking UCPath…", meta: "Person Lookup · Ortega, Lin" };
const SESSION = AssistantReplyPartsSchema.parse([{ kind: "session", runId: ID, ...TEXT }])[0];

async function draw(parts: readonly AssistantReplyPart[], view?: Partial<AssistantSessionView>, crossCheck?: { stopping: boolean }, proposal?: ReplyProposal) {
  const opened: AssistantDataTarget[] = [], stopped: string[] = [];
  const sessions = view && new Map([[ID, AssistantSessionViewSchema.parse({ runId: ID, rowRevision: 1, ...TEXT, state: "running", stop: null, ...view })]]);
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root?.render(createElement(AssistantReplyParts, { parts, proposal, sessions, onOpen: target => opened.push(target), onStop: stop => stopped.push(stop.runId),
    ...(crossCheck === undefined ? {} : { crossCheck: { messageId: ID, label: "Cross-check · Separations tracker" as const, completed: 20, total: 45,
      stopping: crossCheck.stopping, onStop: () => stopped.push("cross-check") } }) })));
  return { host, opened, stopped };
}

it("draws every inline kind in one message with its bullets", async () => {
  const runs: AssistantInline[] = [{ kind: "plain", text: "End date " }, { kind: "bold", text: "changed" }, { kind: "value", previous: "04/24/2031", value: "04/23/2031" },
    { kind: "failure", code: "ASSISTANT_HISTORY_UNAVAILABLE", text: "Failed" }, { kind: "link", label: "Show in Queue", target: TARGET }];
  const parts = AssistantReplyPartsSchema.parse([{ kind: "text", runs }, { kind: "bullets", items: [runs, runs] }]);
  const view = await draw(parts);
  assert.equal(view.host.querySelectorAll(".hub-message").length, 1);
  assert.equal(view.host.querySelectorAll("li").length, 2);
  assert.equal(view.host.querySelector("p")?.textContent, "End date changed04/24/2031 04/23/2031FailedShow in Queue");
  assert.equal(view.host.querySelector("del")?.textContent, "04/24/2031");
  assert.equal(view.host.querySelector(".reply-failure")?.textContent, "Failed");
  assert.equal(view.host.querySelectorAll("button").length, 0);
  const link = view.host.querySelector<HTMLAnchorElement>("a[href]")!;
  assert.equal(link.textContent, "Show in Queue");
  await act(async () => link.click());
  assert.deepEqual(view.opened, [TARGET]);
  assert.deepEqual(view.stopped, []);
});

it("renders a Separations dry-run confirmation without its internal stopping point", async () => {
  const operation = AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: "separations", submission: { documentNumber: "4510" }, reviewed: "a".repeat(64) });
  const parts = assistantProposalParts({ label: "Start Separations", dryRun: true, options: null, effect: "Stops before the commit: Clear Pending Terminations.", rows: [{ title: "Sample Dana", display: { kind: "document", documentNumber: "4510" }, operation }] });
  const { host } = await draw(parts);
  assert.match(host.textContent ?? "", /Dry run, saves nothing\./u);
  assert.doesNotMatch(host.textContent ?? "", /Stops before the commit|Runs in a hidden browser/u);
  assert.match(host.textContent ?? "", /Reply yes to start this dry run, or tell me what to change\./u);
  assert.doesNotMatch(host.textContent ?? "", /file it|save all/u);
  assert.equal(host.querySelectorAll("button").length, 0);
});

it("tells a real, a dry and a reading card apart in the title area and in the request", async () => {
  const card = async (label: string, dryRun: boolean, effect: string) => {
    const operation = AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: "separations", submission: { documentNumber: "4510" }, reviewed: "a".repeat(64) });
    const options = { browserMode: "headless", captureBrowserScreenshots: true, priority: "interactive" } as const;
    const parts = assistantProposalParts({ label, dryRun, options, effect, rows: [{ title: "Sample Dana", display: { kind: "document", documentNumber: "4510" }, operation }] });
    const { host } = await draw(parts, undefined, undefined, { from: 0, state: "open" });
    const read = [".reply-proposal-title", ".reply-proposal-mode", ".reply-ask"].map(part => host.querySelector(part)?.textContent);
    await act(async () => root?.unmount());
    return read;
  };
  const cards = [await card("Start Separations", false, "Runs for real and saves."), await card("Start Separations", true, "Stops before the commit: Clear Pending Terminations."),
    await card("Start Person Lookup", false, "Reads data and saves nothing.")];
  assert.deepEqual(cards.map(([title, mode]) => [title, mode]), [["Start Separations", undefined], ["Start Separations", "Dry run, saves nothing."], ["Start Person Lookup", undefined]]);
  assert.deepEqual(cards.map(([, , ask]) => ask), ["Reply yes to file it", "Reply yes to start this dry run", "Reply yes to start this lookup"]);
});

const RUNS = ["00000000-0000-4000-8000-000000000011", "00000000-0000-4000-8000-000000000012"];
it.each<{ states: AssistantSessionView["state"][]; line: string | undefined; folded: number }>([
  { states: ["done", "done"], line: "2 runs done", folded: 2 },
  { states: ["done", "failed"], line: "1 run done, 1 failed", folded: 2 },
  { states: ["done", "running"], line: undefined, folded: 0 },
])("folds ended runs in a row into one line and leaves a running one out: $states", async ({ states, line, folded }) => {
  const parts = AssistantReplyPartsSchema.parse(RUNS.map(runId => ({ kind: "session", runId, ...TEXT })));
  const sessions = new Map(states.map((state, index) => [RUNS[index], AssistantSessionViewSchema.parse({ runId: RUNS[index], rowRevision: 1, ...TEXT, meta: state, state, stop: null })]));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(AssistantReplyParts, { parts, sessions, onOpen() {}, onStop() {} })));
  assert.equal(host.querySelector("summary")?.textContent, line);
  assert.equal(host.querySelectorAll("details .reply-session").length, folded);
  assert.equal(host.querySelectorAll(".reply-session").length, 2);
  assert.equal(host.querySelector("details[open]") === null, true);
});

it.each([false, true])("shows one cross-check chip with 20 of 45 rows and one Stop until requested (%s)", async stopping => {
  const view = await draw([], undefined, { stopping });
  assert.equal(view.host.querySelectorAll(".reply-session").length, 1);
  assert.match(view.host.querySelector("[role=status]")?.textContent ?? "", /20 of 45 rows/u);
  const buttons = view.host.querySelectorAll("button");
  assert.equal(buttons.length, stopping ? 0 : 1);
  if (stopping) assert.match(view.host.textContent ?? "", /Stopping/u);
  else {
    await act(async () => buttons[0]?.click());
    assert.deepEqual(view.stopped, ["cross-check"]);
  }
});

it("names the run on a keyboard-reachable Stop and spins while the run is live", async () => {
  const stop = { runId: ID, descriptor: { kind: "command", key: "cancel", command: "cancel", label: "Cancel", expectedVersion: 1, intent: "destructive", placement: ["footer"] } };
  const view = await draw([SESSION], AssistantSessionViewSchema.parse({ runId: ID, rowRevision: 1, label: TEXT.label, meta: TEXT.meta, state: "running", stop }));
  const button = view.host.querySelector("button")!;
  assert.equal(button.textContent, "Stop");
  assert.equal(button.tabIndex, 0);
  assert.equal(button.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)?.textContent).join(" | "), `${TEXT.label} | ${TEXT.meta}`);
  assert(view.host.querySelector(".reply-spinner"));
  await act(async () => button.click());
  assert.deepEqual(view.stopped, [ID]);
});

it.each(Object.entries(SESSION_CHIP_STATE))("draws a %s run without Stop unless the server offers one", async (status, chip) => {
  const view = await draw([SESSION], { state: status as AssistantSessionView["state"] });
  assert.equal(view.host.querySelector(".reply-session")?.getAttribute("data-state"), chip);
  assert.equal(view.host.querySelector(".reply-spinner") !== null, chip === "running" || chip === "stopping");
  assert.equal(view.host.querySelector("button") === null, true);
});

it.each([{ state: "done", label: "Done" }, { state: "failed", label: "Failed" }, { state: "cancelled", label: "Stopped" }, { state: "interrupted", label: "Interrupted" }] as const)("names a terminal run $label", async ({ state, label }) => {
  const view = await draw([SESSION], { state, meta: state });
  assert.equal(view.host.querySelector(".reply-session small")?.textContent, label);
  assert.ok(view.host.querySelector(".reply-spinner, button") === null);
});

it("claims no progress for a session the server has not described", async () => {
  const view = await draw([SESSION]);
  assert.equal(view.host.textContent, TEXT.label + TEXT.meta);
  assert.equal(view.host.querySelector(".reply-spinner, button") === null, true);
});

it("records who filed under a typed yes, and nothing for an unrecorded one", async () => {
  const view = await draw(AssistantReplyPartsSchema.parse([{ kind: "answered", attribution: ATTRIBUTION, at: AT }, { kind: "answered", attribution: { kind: "unrecorded" }, at: AT }]));
  assert.equal(view.host.querySelectorAll("p").length, 1);
  assert.match(view.host.textContent ?? "", /^You replied yes · \d{1,2}:31 [AP]M$/u);
});

it("stops the spinner under reduced motion", () => {
  const css = readFileSync("src/dashboard/surfaces/assistant/assistant-reply-parts.css", "utf8");
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.reply-spinner\{animation:none\}/u);
});

it("fails the type check on an unknown kind", () => {
  // @ts-expect-error an unknown part kind is not a reply part
  const part: AssistantReplyPart = { kind: "table" };
  // @ts-expect-error an unknown inline kind is not an inline run
  const run: AssistantInline = { kind: "button" };
  assert.deepEqual([part.kind as string, run.kind as string], ["table", "button"]);
});

it("draws each plan step with its state named and no button", async () => {
  const states = ["pending", "running", "done", "failed", "skipped", "waiting-for-yes"] as const;
  const parts = AssistantReplyPartsSchema.parse([{ kind: "plan", steps: states.map(state => ({ state, runs: [{ kind: "plain", text: state }] })) }]);
  const view = await draw(parts);
  assert.deepEqual([...view.host.querySelectorAll("li")].map(li => li.getAttribute("data-state")), [...states]);
  assert.equal(view.host.querySelectorAll("ol > li").length, 6);
  assert.equal(view.host.querySelectorAll(".reply-spinner").length, 1);
  assert.match(view.host.querySelector("li:last-child")!.textContent, /^Waiting for your yes: /);
  assert.equal(view.host.querySelectorAll("button").length, 0);
  assert.equal(AssistantReplyPartsSchema.safeParse([{ kind: "plan", steps: [{ state: "later", runs: [{ kind: "plain", text: "x" }] }] }]).success, false);
});

const REQUEST = "Reply yes to start, or tell me what to change.";
const line = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const HEADING: AssistantReplyPart = { kind: "text", runs: [{ kind: "bold", text: "Start Person Lookup" }] };
const PROPOSAL: AssistantReplyPart[] = [HEADING, line("Reads data and saves nothing."), line(REQUEST)];

it.each([
  { name: "one run", rows: 1, confirm: REQUEST },
  { name: "a batch", rows: 3, confirm: "Reply yes to start all 3, or tell me which to skip or change." },
])("frames a marked proposal for $name with the typed yes on its own row and no control", async ({ rows, confirm }) => {
  const said: AssistantReplyPart = { kind: "bullets", items: Array.from({ length: rows }, (_, index) => [{ kind: "value", value: `Row ${String(index)}` }]) };
  const view = await draw([HEADING, said, line(confirm)], undefined, undefined, { from: 0, state: "open" });
  assert.equal(view.host.querySelectorAll(".reply-proposal").length, 1);
  assert.equal(view.host.querySelector(".reply-proposal-confirm")?.textContent, confirm);
  assert.equal(view.host.querySelectorAll(".reply-proposal-said li").length, rows);
  assert.equal(view.host.querySelectorAll("button").length, 0);
});

it("frames nothing the server did not mark, even a whole proposal quoted from a document", async () => {
  const view = await draw([line("The worksheet says:"), ...PROPOSAL]);
  assert.equal(view.host.querySelector(".reply-proposal, .lucide-hourglass") === null, true);
  assert.match(view.host.textContent ?? "", /Reply yes to start, or tell me what to change\./u);
});

it("keeps the model's words and a started run outside the frame", async () => {
  const view = await draw([line("Two people match."), SESSION, ...PROPOSAL], undefined, undefined, { from: 2, state: "open" });
  const frame = view.host.querySelector(".reply-proposal");
  assert.equal(frame?.textContent, "Start Person LookupReply yes to start this lookup, or tell me what to change.");
  assert.equal(frame?.contains(view.host.querySelector(".reply-session")), false);
  assert.match(view.host.textContent ?? "", /^Two people match\./u);
});

it.each([
  { proposal: { from: 0, state: "answered", answer: { at: AT } }, label: /^You replied yes · \d{1,2}:31 [AP]M$/u },
  { proposal: { from: 0, state: "superseded" }, label: /^Closed without a yes$/u },
] as const)("shows an $proposal.state proposal as closed and asks for nothing", async ({ proposal, label }) => {
  const view = await draw(PROPOSAL, undefined, undefined, proposal);
  assert.match(view.host.querySelector(".reply-proposal-confirm")?.textContent ?? "", label);
  assert.equal(view.host.querySelector(".lucide-hourglass") === null, true);
  assert.doesNotMatch(view.host.textContent ?? "", /Reply yes to/u);
});

it("gives a proposal saved in one part its waiting row while open and its closed row after", async () => {
  const saved = line("Check 4 people? Reply yes to start.");
  const open = await draw([saved], undefined, undefined, { from: 0, state: "open" });
  assert.equal(open.host.querySelector(".reply-proposal-confirm")?.textContent, "Check 4 people? Reply yes to start.");
  assert.equal(open.host.querySelectorAll(".lucide-hourglass").length, 1);
  await act(async () => root?.unmount());
  const closed = await draw([saved], undefined, undefined, { from: 0, state: "superseded" });
  assert.equal(closed.host.querySelector(".reply-proposal-confirm")?.textContent, "Closed without a yes");
});

it("numbers the steps the model numbered", async () => {
  const view = await draw([{ kind: "bullets", start: 4, items: [[{ kind: "plain", text: "Open Logs" }]] }]);
  assert.equal(view.host.querySelector("ol.reply-bullets")?.getAttribute("start"), "4");
});

it("marks a refusal and leaves it outside the proposal frame", async () => {
  const view = await draw([{ kind: "text", runs: [{ kind: "failure", code: "ASSISTANT_HISTORY_UNAVAILABLE", text: "Failed" }] }, { kind: "text", runs: [{ kind: "plain", text: "Try again." }] }]);
  assert.equal(view.host.querySelectorAll(".reply-refusal svg").length, 1);
  assert.equal(view.host.querySelector(".reply-proposal") === null, true);
});

it.each(["done", "partial", "failed", "interrupted", "cancelled"] as const)("marks a run that ended as %s with its own outcome", async state => {
  const view = await draw([SESSION], { state });
  assert.equal(view.host.querySelector(".reply-session-mark")?.getAttribute("data-outcome"), state);
});

it.each([{ state: "done", label: "Done" }, { state: "partial", label: "Partially done" }, { state: "failed", label: "Failed" },
  { state: "interrupted", label: "Interrupted" }, { state: "cancelled", label: "Stopped" }] as const)("says $label and the step in words when a planned run ends", async ({ state, label }) => {
  const view = await draw([SESSION], { state, meta: "Step 2 of 3" });
  assert.equal(view.host.querySelector(".reply-session small")?.textContent, `${label} · Step 2 of 3`);
});

it.each(Object.entries(WORKSHEET_SCOPE))('renders the captured %s worksheet in the composer', async (state, story) => {
  root = createRoot(document.body);
  await act(async () => root?.render(story.render()));
  const badge = document.querySelector(story.ready ?? '[data-worksheet-scope]');
  assert.ok(badge);
  assert.ok(badge.closest('.hub-composer-wrap'));
  assert.match(badge.textContent ?? '', /Roster 1, New hires/u);
  assert.equal(badge.querySelector('[role="status"]') !== null, state === 'over-limit');
});

it('renders the running worksheet check session', async () => {
  root = createRoot(document.body);
  await act(async () => root?.render(WORKSHEET_CHECK.loading.render()));
  assert.match(document.querySelector('.reply-session[data-state="running"]')?.textContent ?? '', /4 of 12 rows/u);
});

it("keeps a wide table one real table in its own named region that the keyboard can reach", async () => {
  const cells = [["Sample, Avery", "Emergency Contact", "The page did not load in time and the form was never submitted"], ["Vega, Morgan", "Person Lookup", "Employee ID not found"]];
  const { host } = await draw([{ kind: "bullets", items: cells.map(([person, workflow, reason]) => [{ kind: "plain", text: `Person: ${person} · Workflow: ${workflow} · Reason: ${reason}` }]) }]);
  const region = host.querySelector<HTMLElement>('[role="region"]');
  assert.equal(region?.getAttribute("aria-label"), "Table: Person, Workflow, Reason");
  assert.equal(region?.tabIndex, 0);
  assert.deepEqual([...host.querySelectorAll('thead th[scope="col"]')].map(name => name.textContent), ["Person", "Workflow", "Reason"]);
  assert.deepEqual([...host.querySelectorAll("tbody tr")].map(line => [...line.children].map(cell => cell.textContent)), cells);
  assert.equal(host.querySelectorAll('tbody th[scope="row"]').length, 2);
  assert.equal(host.querySelectorAll("dl, li").length, 0);
});
