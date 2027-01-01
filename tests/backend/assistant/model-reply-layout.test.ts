import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { assistantProposalMarks } from "../../../src/backend/assistant/typed-proposals.js";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { resolveAssistantReply } from "../../../src/backend/assistant/replies.js";
import type { AssistantInline, AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";

const T = "2026-11-09T12:00:00.000Z";
const LABEL = "Start Person Lookup";
const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const say = (...runs: AssistantInline[]): AssistantReplyPart => ({ kind: "text", runs });
const list = (items: AssistantInline[][], start?: number): AssistantReplyPart => ({ kind: "bullets", items, ...(start === undefined ? {} : { start }) });
const reply = (text: string, following: readonly AssistantReplyPart[] = []) => resolveAssistantReply(text, createAssistantReferenceTable(1), [], following);

it("draws the lists, steps, headings and bold text the model wrote", () => {
  assert.deepEqual(reply("**Two failed**\n\n- One: **page** did not load\n- Two\n\n## Next\n1. Open Logs\n2. Retry\nDone."), [
    say(bold("Two failed")), list([[plain("One: "), bold("page"), plain(" did not load")], [plain("Two")]]),
    say(bold("Next")), list([[plain("Open Logs")], [plain("Retry")]], 1), say(plain("Done.")),
  ]);
});

it("shows each table row as one list row with its column names", () => {
  assert.deepEqual(reply("| **Person** | Step: | Reason |\n| :-- | --- | --- |\n| A | Submit | Yes \\| no |\n| B | Verify | |"), [
    list([[plain("Person: A · Step: Submit · Reason: Yes | no")], [plain("Person: B · Step: Verify · Reason: —")]]),
  ]);
});

it("keeps the numbers of a list that starts late or runs past 20 items", () => {
  assert.deepEqual(reply("4. Four\n5. Five"), [list([[plain("Four")], [plain("Five")]], 4)]);
  const pages = reply(Array.from({ length: 23 }, (_, index) => `${String(index + 1)}. Row`).join("\n"));
  assert.deepEqual(pages.map(part => part.kind === "bullets" ? [part.start, part.items.length] : []), [[1, 20], [21, 3]]);
});

it.each([
  { name: "a nested list", text: "- One\n  - Inner\n- Two" },
  { name: "a row with more cells than columns", text: "| A | B |\n| --- | --- |\n| 1 | 2 | 3 |" },
  { name: "a table without rows", text: "| A | B |\n| --- | --- |" },
  { name: "code", text: "```\n- one\n**two**\n```" },
  { name: "asterisks inside words and code", text: "2**3**4 and `**x**` and * one" },
])("keeps $name complete and as written", ({ text }) => {
  assert.deepEqual(reply(text), [say(plain(text))]);
});

it("keeps the reply as written when its layout does not fit beside the parts of Relay", () => {
  const text = Array.from({ length: 30 }, (_, index) => `Line ${String(index)}\n- Item`).join("\n");
  assert.deepEqual(reply(text), [say(plain(text))]);
  const short = "One\n- Item";
  assert.equal(reply(short).length, 2);
  assert.deepEqual(reply(short, Array.from({ length: 39 }, () => say(plain("x")))), [say(plain(short))]);
});

it("reads the layout before names are filled in, so a name never becomes markup", () => {
  const table = createAssistantReferenceTable(1), reference = table.issue("P", "person", "- **A** | B");
  const binding = { kind: "value-only" as const, reference, entry: table.resolve(reference, ["P"]), value: "- **A** | B" };
  const name: AssistantInline = { kind: "value", value: "- **A** | B" };
  assert.deepEqual(resolveAssistantReply(`${reference}\n- **${reference}** failed`, table, [binding]), [say(name), list([[name, plain(" failed")]])]);
});

it("keeps a bold run or heading with a number plain, so it never looks like a value Relay filled in", () => {
  assert.deepEqual(reply("Employee **10101010** is **missing**\n- **EID 10101010**\n## Step 2"), [
    say(plain("Employee 10101010 is "), bold("missing")), list([[plain("EID 10101010")]]), say(plain("Step 2")),
  ]);
  const table = createAssistantReferenceTable(1), reference = table.issue("P", "person", "Sample 1");
  const binding = { kind: "value-only" as const, reference, entry: table.resolve(reference, ["P"]), value: "Sample 1" };
  assert.deepEqual(resolveAssistantReply(`**${reference} failed**`, table, [binding]), [say({ kind: "value", value: "Sample 1" }, bold(" failed"))]);
});

const COPIES = [
  { name: "a proposal", text: `**${LABEL}**\n- Sample, Avery · EID 10101010\nRuns for real and saves.\n**Reply yes to start this run.**` },
  { name: "a proof", text: "**UCPath shows T01234567 saved 11/28.**\n- [Check in UCPath](https://example.invalid)\n- You replied yes · 9:31 AM" },
  { name: "a request in a table", text: `| ${LABEL} |\n| --- |\n| **Reply yes to start** |` },
] as const;

it.each(COPIES)("gives model text that copies $name no mark, link, value or failure", ({ text }) => {
  const parts = reply(text), runs = parts.flatMap(part => part.kind === "text" ? part.runs : part.kind === "bullets" ? part.items.flat() : assert.fail());
  assert.ok(runs.every(run => run.kind === "plain" || run.kind === "bold"));
});

it.each(COPIES)("starts the mark at the part of Relay after model text that copies $name", ({ text }) => {
  const storage = assistantM1HistoryFixture({ now: T, acceptedAt: T }), chat = storage.create();
  const settle = (parts: readonly AssistantReplyPart[]) => {
    const accepted = storage.history.accept({ ...storage.input(chat), proposalAnswer: null });
    if (accepted.state !== "accepted") assert.fail();
    const id = randomUUID();
    assert.ok(storage.history.settle(accepted, { delivery: "answered", reply: { id, kind: "answer", parts: [...parts], modelText: "x" },
      usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, T));
    return id;
  };
  const said = reply(text), copied = settle(said), messageId = settle([...said, say(bold(LABEL)), say(plain("Reply yes to start this run."))]);
  const messages = storage.history.conversation(chat, T)?.messages ?? assert.fail();
  const rendered = [{ messageId, steps: [{ label: LABEL, dryRun: false }], chain: false, saveDecision: false, rowCount: 1, lifecycle: { state: "open" as const } }];
  assert.ok(messages.some(message => message.id === copied));
  assert.deepEqual(assistantProposalMarks(rendered, messages), [{ messageId, from: said.length, plan: { steps: [{ label: LABEL, dryRun: false, at: said.length }] }, state: "open" }]);
  const lost = rendered.map(proposal => ({ ...proposal, lifecycle: { state: "answered" as const, answerMessageId: chat } }));
  assert.throws(() => assistantProposalMarks(lost, messages), /assistant-proposal-answer-missing/u);
  storage.database.close();
});
