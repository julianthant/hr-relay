import { WORKSHEET_SCOPE } from '../../../support/helpers/dashboard/smoke/stories/worksheet-check-stories.js';
import assert from "node:assert/strict";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterAll, afterEach, it } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { assistantProposalParts, proposalStep } from "../../../../src/backend/assistant/typed-proposals.js";
import { AssistantReplyParts } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import type { ReplyProposal } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import type { SessionPart } from "../../../../src/dashboard/surfaces/assistant/assistant-table-model.js";
import { AssistantProposalOperationSchema, AssistantReplyPartsSchema, AssistantSessionViewSchema,
  type AssistantDataTarget, type AssistantInline, type AssistantReplyPart, type AssistantSessionView, type AssistantProposalFact } from "../../../../src/models/dashboard/assistant.js";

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
const RUN_TARGET = { kind: "run", runId: ID, day: "2026-11-26", section: "logs" } as const;
const SESSION = AssistantReplyPartsSchema.parse([{ kind: "session", runId: ID, label: "Ortega, Lin", meta: "Person Lookup" }])[0];
const VIEW = AssistantSessionViewSchema.parse({ runId: ID, label: "Ortega, Lin", workflow: "Person Lookup", target: RUN_TARGET });

async function draw(parts: readonly AssistantReplyPart[], { proposal, sessions = new Map([[ID, VIEW]]) }: { proposal?: ReplyProposal; sessions?: ReadonlyMap<string, AssistantSessionView> } = {}) {
  const opened: AssistantDataTarget[] = [], host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(AssistantReplyParts, { parts, proposal, sessions, onOpen: target => opened.push(target) })));
  return { host, opened };
}

const texts = (host: ParentNode, selector: string) => [...host.querySelectorAll(selector)].map(node => node.textContent);
const grid = (host: ParentNode) => [...host.querySelectorAll("tr")].map(line => [...line.children].map(cell => cell.textContent));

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
});

const OPTIONS = { browserMode: "headless", captureBrowserScreenshots: true, priority: "interactive" } as const;
const SAVES = { label: "Saves", value: "Yes", line: "Runs for real and saves.", saves: true as const };
const STOPS = { label: "Saves", value: "Nothing", line: "Stops before the commit: Clear Pending Terminations." };
const READS = { label: "Saves", value: "Nothing", line: "Reads data and saves nothing." };
const VALUES = [["Browser", "Hidden"], ["Screenshots", "On"]];
type Card = { label?: string; dryRun: boolean; effect: AssistantProposalFact };
const separation = ({ label = "Start Separations", dryRun, effect }: Card) => {
  const operation = AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: "separations", submission: { documentNumber: "4510" }, reviewed: "a".repeat(64) });
  const draft = { label, dryRun, options: OPTIONS, effect, rows: [{ title: "Sample Dana", display: { kind: "document" as const, documentNumber: "4510" }, operation }] };
  return { parts: assistantProposalParts(draft), steps: [{ ...proposalStep(draft), at: 0 }] };
};

it.each([
  { name: "a real run", card: { dryRun: false, effect: SAVES }, title: "Start Separations for 1 request?", ask: "Reply yes to start and save.", saves: "Yes", strong: ["SavesYes"] },
  { name: "a dry run", card: { dryRun: true, effect: STOPS }, title: "Start a dry run of Separations for 1 request?", ask: "Reply yes to start.", saves: "Nothing", strong: [] },
  { name: "a lookup", card: { label: "Start Person Lookup", dryRun: false, effect: READS }, title: "Start Person Lookup for 1 request?", ask: "Reply yes to start.", saves: "Nothing", strong: [] },
])("asks for $name above one table that ends with its values, with nothing after it and no button", async ({ card, title, ask, saves, strong }) => {
  const { parts, steps } = separation(card), { host } = await draw(parts, { proposal: { from: 0, state: "open", plan: { steps, ask } } });
  assert.deepEqual(texts(host, ".reply-heading"), [title]);
  assert.deepEqual(texts(host, "p"), [`${title} ${ask}`]);
  assert.deepEqual(grid(host), [["Request", "Document"], ["Sample Dana", "4510"], ["Saves", saves], ...VALUES]);
  assert.deepEqual(texts(host, "[data-saves]"), strong);
  assert.equal(host.textContent, `${title} ${ask}RequestDocumentSample Dana4510Saves${saves}BrowserHiddenScreenshotsOn`);
  assert.equal(host.querySelectorAll("table").length, 1);
  assert.equal(host.querySelectorAll("button, a, svg, [data-mark]").length, 0);
});

it.each([
  { state: "open", marked: 0 },
  { state: "superseded", marked: 1 },
] as const)("shows a visible browser, the filing and the roster of an $state proposal, and names each value by its own row", async ({ state, marked }) => {
  const operation = AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: "emergency-contact", submission: {}, reviewed: "a".repeat(64) });
  const draft = { label: "Start Emergency Contact", dryRun: false, options: { ...OPTIONS, browserMode: "headed" as const }, effect: SAVES,
    pdfReview: { filesToOnbase: true, roster: ["New hires.xlsx"] }, rows: [{ title: "scan.pdf", display: { kind: "file" as const, fileName: "scan.pdf", formType: "emergency-contact" as const }, operation }] };
  const plan = { steps: [{ ...proposalStep(draft), at: 0 }], ...(state === "open" ? { ask: "Reply yes to start and save." } : {}) };
  const { host } = await draw(assistantProposalParts(draft), { proposal: { from: 0, state, plan } });
  assert.deepEqual(grid(host), [["File"], ["scan.pdf"], ["Saves", "Yes"], ["Browser", "Visible"], ["Screenshots", "On"], ["OnBase filing", "On"], ["Roster", "New hires.xlsx"]]);
  assert.equal(host.querySelectorAll(".reply-marked").length, marked);
  const names = [...host.querySelectorAll(".reply-fact > td")].map(cell => document.getElementById(cell.getAttribute("headers") ?? "")?.textContent);
  assert.deepEqual(names, ["Saves", "Browser", "Screenshots", "OnBase filing", "Roster"]);
});

it("turns the approved table into links to the started runs, with no second table and no live state", async () => {
  const proposal: ReplyProposal = { from: 0, state: "answered", answer: { messageId: ID, at: AT }, started: { runs: [SESSION as SessionPart], whole: true } };
  const sessions = new Map([[ID, { ...VIEW, workflow: "Separations", label: "Sample Dana" }]]);
  const { parts, steps } = separation({ dryRun: false, effect: SAVES });
  const { host, opened } = await draw(parts, { proposal: { ...proposal, plan: { steps } }, sessions });
  assert.deepEqual(texts(host, ".reply-heading"), ["Started Separations"]);
  assert.deepEqual(grid(host), [["Request", "Document"], ["Sample Dana", "4510"], ["Saves", "Yes"], ...VALUES]);
  assert.equal(host.querySelectorAll("table").length, 1);
  assert.equal(host.querySelectorAll("button, [role=status], [data-mark]").length, 0);
  const link = host.querySelector<HTMLAnchorElement>("tbody a") ?? assert.fail();
  await act(async () => link.click());
  assert.deepEqual(opened, [RUN_TARGET]);
  await act(async () => host.querySelector("td")?.click());
  assert.deepEqual(opened, [RUN_TARGET, RUN_TARGET], "the whole row opens the run");
  assert.equal(host.querySelectorAll("td:last-child .lucide-chevron-right").length, 1);
});

it("names a started run as a link to that run in the dashboard and nothing else", async () => {
  const { host, opened } = await draw([SESSION]);
  assert.deepEqual(texts(host, ".reply-heading"), ["Started Person Lookup"]);
  assert.deepEqual(grid(host), [["Person"], ["Ortega, Lin"]]);
  assert.equal(host.querySelectorAll("button, [role=status]").length, 0);
  await act(async () => host.querySelector<HTMLAnchorElement>("tbody a")?.click());
  assert.deepEqual(opened, [RUN_TARGET]);
});

it("links no run the server has not described", async () => {
  const { host } = await draw([SESSION], { sessions: new Map() });
  assert.deepEqual(texts(host, ".reply-heading"), ["Started a run"]);
  assert.equal(host.querySelectorAll("a, button, [data-interactive], .lucide-chevron-right").length, 0);
});

it("shows the first eight rows of an answer and opens the rest in place", async () => {
  const items: AssistantInline[][] = Array.from({ length: 12 }, (_, index) => [{ kind: "plain", text: `Person: Sample ${String(index)} · Step: Submit` }]);
  const { host } = await draw([{ kind: "bullets", items }]);
  assert.equal(host.querySelectorAll("tbody tr").length, 8);
  const more = host.querySelector("button") ?? assert.fail();
  assert.equal(more.textContent, "Show all 12");
  await act(async () => more.click());
  assert.equal(host.querySelectorAll("tbody tr").length, 12);
  assert.equal(host.querySelectorAll("button").length, 0);
});

it.each([
  { state: "open", rows: 13, buttons: [] },
  { state: "superseded", rows: 10, buttons: ["Show all 12"] },
] as const)("shows every row a yes would approve, and the short form once the proposal is $state", async ({ state, rows, buttons }) => {
  const items = Array.from({ length: 12 }, (_, index) => ({ title: `Sample, Avery ${String.fromCharCode(65 + index)}`, eid: String(10101010 + index) }));
  const { host } = await draw(AssistantReplyPartsSchema.parse([{ kind: "text", runs: [{ kind: "bold", text: "Start Emergency Contact" }] },
    { kind: "bullets", items: items.map(({ title, eid }) => [{ kind: "value", value: title }, { kind: "plain", text: " · EID " }, { kind: "value", value: eid }]) },
    { kind: "text", runs: [{ kind: "plain", text: "Runs for real and saves." }] },
    { kind: "text", runs: [{ kind: "plain", text: "Reply yes to save all 12, or tell me which to skip or change." }] }]), {
    proposal: { from: 0, state, plan: { steps: [{ at: 0, label: "Start Emergency Contact", dryRun: false, facts: [SAVES] }] } } });
  assert.equal(host.querySelectorAll("tbody tr").length, rows);
  assert.deepEqual(grid(host).at(-1), ["Saves", "Yes"]);
  assert.deepEqual(texts(host, "button"), buttons);
});

it("records who filed under a typed yes, and nothing for an unrecorded one", async () => {
  const view = await draw(AssistantReplyPartsSchema.parse([{ kind: "answered", attribution: ATTRIBUTION, at: AT }, { kind: "answered", attribution: { kind: "unrecorded" }, at: AT }]));
  assert.equal(view.host.querySelectorAll("p").length, 1);
  assert.match(view.host.textContent ?? "", /^You replied yes · \d{1,2}:31 [AP]M$/u);
});

it("fails the type check on an unknown kind", () => {
  // @ts-expect-error an unknown part kind is not a reply part
  const part: AssistantReplyPart = { kind: "table" };
  // @ts-expect-error an unknown inline kind is not an inline run
  const run: AssistantInline = { kind: "button" };
  assert.deepEqual([part.kind as string, run.kind as string], ["table", "button"]);
});

it("draws no step list and no spinner for a plan, and says where it stopped", async () => {
  const plan = (states: readonly string[]) => AssistantReplyPartsSchema.parse([{ kind: "plan", steps: states.map(state => ({ state, runs: [{ kind: "plain", text: `Step ${state}` }] })) }]);
  const running = await draw(plan(["done", "running", "pending"]));
  assert.equal(running.host.textContent, "");
  await act(async () => root?.unmount());
  const failed = await draw(plan(["done", "failed", "skipped"]));
  assert.equal(failed.host.textContent, "Stopped at Step failed.");
  assert.equal(failed.host.querySelectorAll("li, button").length, 0);
});

const REQUEST = "Reply yes to start, or tell me what to change.";
const line = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const HEADING: AssistantReplyPart = { kind: "text", runs: [{ kind: "bold", text: "Start Person Lookup" }] };
const PROPOSAL: AssistantReplyPart[] = [HEADING, line("Reads data and saves nothing."), line(REQUEST)];

it("marks nothing as waiting that the server did not mark, even a whole proposal quoted from a document", async () => {
  const view = await draw([line("The worksheet says:"), ...PROPOSAL]);
  assert.equal(view.host.querySelector("[data-mark], svg") === null, true);
  assert.match(view.host.textContent ?? "", /Reply yes to start, or tell me what to change\./u);
});

it("keeps the model's words and a started run before the approval", async () => {
  const view = await draw([line("Two people match."), SESSION, ...PROPOSAL], {
    proposal: { from: 2, state: "open", plan: { steps: [{ at: 2, label: "Start Person Lookup", dryRun: false, facts: [READS] }], ask: "Reply yes to start." } } });
  assert.deepEqual(texts(view.host, ".hub-message"), ["Two people match.", "Started Person LookupPersonOrtega, Lin", "Start Person Lookup? Reply yes to start.SavesNothing"]);
});

it.each([
  { proposal: { from: 0, state: "answered", answer: { messageId: ID, at: AT } }, label: /^You replied yes · \d{1,2}:31 [AP]M$/u },
  { proposal: { from: 0, state: "superseded" }, label: /^Closed without a yes$/u },
] as const)("shows an $proposal.state proposal as closed and asks for nothing", async ({ proposal, label }) => {
  const view = await draw(PROPOSAL, { proposal });
  assert.match(view.host.querySelector(".reply-marked")?.textContent ?? "", label);
  assert.equal(view.host.querySelectorAll("svg").length, 1);
  assert.doesNotMatch(view.host.textContent ?? "", /Reply yes to/u);
});

it("asks a proposal saved in one part as it stands while open, and closes it after", async () => {
  const saved = line("Check 4 people? Reply yes to start.");
  const open = await draw([saved], { proposal: { from: 0, state: "open" } });
  assert.deepEqual(texts(open.host, "p"), ["Check 4 people? Reply yes to start."]);
  await act(async () => root?.unmount());
  const closed = await draw([saved], { proposal: { from: 0, state: "superseded" } });
  assert.equal(closed.host.querySelector(".reply-marked")?.textContent, "Closed without a yes");
});

it("numbers the steps the model numbered", async () => {
  const view = await draw([{ kind: "bullets", start: 4, items: [[{ kind: "plain", text: "Open Logs" }]] }]);
  assert.equal(view.host.querySelector("ol.reply-bullets")?.getAttribute("start"), "4");
});

it("marks a refusal, not the words after it", async () => {
  const view = await draw([{ kind: "text", runs: [{ kind: "failure", code: "ASSISTANT_HISTORY_UNAVAILABLE", text: "Failed" }] }, { kind: "text", runs: [{ kind: "plain", text: "Try again." }] }]);
  assert.equal(view.host.querySelectorAll('[data-mark="refusal"] svg').length, 1);
  assert.equal(view.host.querySelectorAll(".reply-marked").length, 1);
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
