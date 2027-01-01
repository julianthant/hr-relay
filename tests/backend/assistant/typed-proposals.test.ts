import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { assistantProposalParts, isTypedYes, plannedRowDisplay } from "../../../src/backend/assistant/typed-proposals.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { parseInputRunText, toRawSubmission } from "../../../src/models/workflow/ingress.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { workflowPlanning } from "../../../src/workflow-kit/workflow.js";
import type { AssistantProposalDraft, AssistantToolContext } from "../../../src/backend/assistant/plugins/plugin.js";
import { AssistantAcceptedTurnSchema, AssistantProposalOperationSchema, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { CommandRequestSchema, StartCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { typedProposalFixture } from "../../support/helpers/assistant-typed-proposals.js";

const T = "2026-11-09T12:00:00.000Z";
const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const entries = (n: number) => Array.from({ length: n }, (_, index) => String(10000001 + index));

function world() {
  const storage = assistantM1HistoryFixture({ now: T, acceptedAt: T }), f = typedProposalFixture(storage, T), chat = storage.create(), table = createAssistantReferenceTable(1);
  const context = (): AssistantToolContext => ({ signal: new AbortController().signal, references: table, actorId: "local-operator", conversationId: chat, operatorText: "x",
    assertCurrent() {}, assertRetainedCurrent() {} });
  const tool = (name: string) => { const found = f.owner.plugin.tools.find(entry => entry.name === name); assert.ok(found?.kind === "proposal"); return found; };
  const accept = (proposalAnswer: unknown = null) => {
    const accepted = storage.history.accept({ ...storage.input(chat), proposalAnswer: AssistantAcceptedTurnSchema.shape.proposalAnswer.parse(proposalAnswer) });
    assert.ok(accepted.state === "accepted"); return accepted;
  };
  const settle = (accepted: ReturnType<typeof accept>, parts: AssistantReplyPart[] = [{ kind: "text", runs: [{ kind: "plain", text: "Done" }] }]) => {
    const id = randomUUID();
    assert.ok(storage.history.settle(accepted, { delivery: "answered", usage, reply: { id, kind: "answer", parts, modelText: "x" } }, T));
    return id;
  };
  const propose = async (name: string, args: unknown) => {
    const source = accept(), draft = await tool(name).prepare(args, context()), renderedMessageId = settle(source, assistantProposalParts(draft));
    return { draft, record: f.owner.issue(draft, { conversationId: chat, renderedMessageId, sourceMessageId: source.acceptedTurn.messageId, revision: storage.revision(chat) }) };
  };
  const yes = (record: Awaited<ReturnType<typeof propose>>["record"]) => accept({ proposalId: record.snapshot.id, proposalRevision: record.snapshot.revision,
    renderedMessageId: record.snapshot.renderedMessageId, renderedDigest: record.snapshot.renderedDigest });
  const answer = (attempt: ReturnType<typeof accept>, check = () => {}) => f.owner.answer(attempt, new AbortController().signal, check);
  const states = (id: string) => f.ports.store.read(id)?.rows.map(row => row.result.state);
  return { storage, f, chat, table, tool, context, accept, settle, propose, yes, answer, states };
}
it("recognises only the closed typed-yes list, ignoring case, spacing and . , !", () => {
  for (const text of ["yes", "Yes!", "  YES. ", "yes file it", "Yes, file it.", "approve", "Go ahead!", "do it"]) assert.equal(isTypedYes(text), true, text);
  for (const text of ["yes, but use the dry run", "yes please", "yes?", "ok", "sure", "no", "y", "do it now", "approved"]) assert.equal(isTypedYes(text), false, text);
});
it("lists a completed document beside the rows covered by yes", async () => {
  const w = world();
  const earlier = w.f.separation("4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" });
  const { record, draft } = await w.propose("propose_workflow_start", { workflow: "separations", entries: ["4502", "4503"], dryRun: false });
  const reply = JSON.stringify(assistantProposalParts(draft));
  assert.match(reply, /Skipped: /u);
  assert.match(reply, /already filed 10\/12/u);
  assert.ok(reply.includes(earlier.envelope.runId));
  assert.equal(record.snapshot.rows.length, 1);
  await w.answer(w.yes(record));
  assert.equal(w.f.submitted.length, 1);
});
it("links a completed run that appears during preflight and excludes its document from yes", async () => {
  const w = world();
  let earlier: ReturnType<typeof w.f.separation> | undefined;
  w.f.knobs.beforePreflight = () => Promise.resolve().then(() => { earlier = w.f.separation("4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" }); });
  const { record, draft } = await w.propose("propose_workflow_start", { workflow: "separations", entries: ["4502", "4503", "4504"], dryRun: false });
  assert.deepEqual(record.snapshot.rows.map(row => row.title), ["4503", "4504"]);
  const parts = assistantProposalParts(draft);
  assert.ok(parts.some(part => part.kind === "bullets" && part.items.some(row => row[0]?.kind === "value" && row[0].value === "4502"
    && row.some(inline => inline.kind === "link" && inline.target.kind === "run" && inline.target.runId === earlier?.envelope.runId
      && inline.label === "already filed 10/12"))));
  assert.match(JSON.stringify(parts), /Reply yes to save all 2/u);
});
it("skips completed documents at yes before their receipts verify filing", async () => {
  const w = world();
  const entries = ["4502", "4503", "4504"];
  const { record } = await w.propose("propose_workflow_start", { workflow: "separations", entries, dryRun: false });
  const terminal = { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" } as const;
  const unverified = [
    w.f.separation("4502", terminal, false, "partial"),
    w.f.separation("4503", terminal, false, "done-with-warnings"),
    w.f.separation("4504", terminal, false, null),
  ];
  assert.deepEqual(record.snapshot.rows.map(row => row.title), entries);
  const reply = JSON.stringify((await w.answer(w.yes(record))).parts);
  for (const run of unverified) assert.ok(reply.includes(run.envelope.runId));
  assert.equal(reply.match(/already completed 10\/12/gu)?.length, 3);
  assert.deepEqual(w.states(record.snapshot.id), ["refused", "refused", "refused"]);
  assert.equal(w.f.submitted.length, 0);
});
it("skips a matching run found at yes and sends no command for that row", async () => {
  const w = world();
  const { record } = await w.propose("propose_workflow_start", { workflow: "separations", entries: ["4502", "4503"], dryRun: false });
  const earlier = w.f.separation("4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" });
  const reply = await w.answer(w.yes(record));
  assert.ok(JSON.stringify(reply.parts).includes(earlier.envelope.runId));
  assert.deepEqual(w.states(record.snapshot.id), ["refused", "applied"]);
  assert.equal(w.f.submitted.length, 1);
});
it("leaves dry-run and read-only proposal rows outside the duplicate guard", async () => {
  const w = world();
  w.f.separation("4502", { state: "queued" });
  const dry = await w.tool("propose_workflow_start").prepare({ workflow: "separations", entries: ["4502"], dryRun: true }, w.context());
  w.f.run();
  const read = await w.tool("propose_workflow_start").prepare({ workflow: "person-lookup", entries: [entries(1)[0]], dryRun: false }, w.context());
  assert.equal(dry.rows.length, 1);
  assert.equal(read.rows.length, 1);
  assert.equal(w.f.knobs.guardReads, 0);
});
it("skips waiting and queued real runs while leaving a dry-run match eligible", async () => {
  const w = world();
  for (const [document, lifecycle] of [
    ["4502", { state: "parked-gate", gateId: "approval", resumeAt: "approval", parkedAt: "2026-10-12T12:00:00.000Z" }],
    ["4503", { state: "queued" }],
  ] as const) w.f.separation(document, lifecycle);
  w.f.separation("4504", { state: "queued" }, true);
  const { record, draft } = await w.propose("propose_workflow_start", { workflow: "separations", entries: ["4502", "4503", "4504"], dryRun: false });
  assert.equal(record.snapshot.rows.length, 1);
  const rendered = JSON.stringify(assistantProposalParts(draft));
  assert.match(rendered, /already waiting/u);
  assert.match(rendered, /already queued/u);
  await w.answer(w.yes(record));
  assert.equal(w.f.submitted.length, 1);
});
it("blocks every row if preflight fails after the proposal and consumes that yes", async () => {
  const w = world();
  const { record } = await w.propose("propose_workflow_start", { workflow: "separations", entries: ["4502", "4503"], dryRun: false });
  w.f.knobs.failure = { code: "RUN_START_READINESS_BLOCKED", text: "Chromium executable is unavailable." };
  const attempt = w.yes(record);
  const reply = await w.answer(attempt);
  assert.match(JSON.stringify(reply.parts), /Chromium executable is unavailable\./u);
  assert.equal(w.f.owner.open(w.chat), undefined);
  assert.deepEqual(w.states(record.snapshot.id), ["refused", "refused"]);
  assert.equal(w.f.submitted.length, 0);
  delete w.f.knobs.failure;
  await assert.rejects(w.answer(attempt), /ASSISTANT_PROPOSAL_REFUSED/u);
});
it("proposes 1 to 20 rows from per-row fresh plans with the reviewed options and refuses 21 or a repeated entry", async () => {
  const w = world();
  for (const n of [1, 20]) {
    const draft: AssistantProposalDraft = await w.tool("propose_workflow_start").prepare({ workflow: "person-lookup", entries: entries(n), dryRun: false }, w.context());
    assert.equal(draft.rows.length, n);
    assert.deepEqual(draft.options, { browserMode: "headless", captureBrowserScreenshots: true, priority: "interactive" });
    assert.equal(new Set(draft.rows.map(row => row.operation.kind === "workflow-start" ? row.operation.reviewed : "")).size, n);
  }
  await assert.rejects(w.tool("propose_workflow_start").prepare({ workflow: "person-lookup", entries: entries(21), dryRun: false }, w.context()));
  await assert.rejects(w.tool("propose_workflow_start").prepare({ workflow: "person-lookup", entries: ["10000001", "10000001"], dryRun: false }, w.context()), /ASSISTANT_PROPOSAL_REFUSED/u);
  await assert.rejects(w.tool("propose_workflow_start").prepare({ workflow: "person-lookup", entries: ["10000001"], dryRun: true }, w.context()), /ASSISTANT_PROPOSAL_REFUSED/u);
  assert.equal(w.f.submitted.length, 0);
});
it("runs each reviewed row under its own claim and command after the typed yes, once, even hours after the proposal", async () => {
  const w = world(), { record } = await w.propose("propose_workflow_start", { workflow: "person-lookup", entries: entries(2), dryRun: false });
  assert.equal(w.f.submitted.length, 0);
  assert.deepEqual(w.states(record.snapshot.id), ["not-started", "not-started"]);
  assert.equal(AssistantProposalSnapshotSchema.safeParse({ ...record.snapshot, rows: [...record.snapshot.rows].reverse() }).success, false);
  assert.equal(AssistantProposalSnapshotSchema.safeParse({ ...record.snapshot, label: "Changed" }).success, false);
  w.f.clock.advanceWall(3 * 3_600_000);
  assert.equal(w.f.owner.open(w.chat)?.snapshot.id, record.snapshot.id);
  const attempt = w.yes(record), reply = await w.answer(attempt);
  assert.equal(w.f.submitted.length, 2);
  assert.deepEqual(w.f.submitted.map(entry => entry.attribution), record.snapshot.rows.map(row => ({ kind: "assistant", requestedBy: "local-operator", profileId: w.storage.profileId(),
    conversationId: w.chat, acceptedMessageId: attempt.acceptedTurn.messageId, binding: { kind: "proposal", proposalId: record.snapshot.id, rowId: row.id } })));
  assert.equal(new Set(w.f.submitted.map(entry => entry.command.commandId)).size, 2);
  assert.deepEqual(w.states(record.snapshot.id), ["applied", "applied"]);
  assert.deepEqual(reply.parts.map(part => part.kind), ["answered", "session", "session"]);
  await assert.rejects(w.answer(attempt), /ASSISTANT_PROPOSAL_REFUSED/u);
  assert.equal(w.f.submitted.length, 2);
  const [first] = w.f.submitted;
  assert.ok(first);
  assert.throws(() => w.f.owner.assertEffect(first.command.commandId, first.command), /custody-unproved/u);
});
it("counts only open proposals as needing the operator: an answered one leaves the count", async () => {
  const w = world(), args = { workflow: "person-lookup", entries: entries(1), dryRun: false };
  assert.equal(w.f.owner.needsYou(), 0);
  const { record } = await w.propose("propose_workflow_start", args);
  assert.equal(w.f.owner.needsYou(), 1);
  const attempt = w.yes(record);
  w.settle(attempt, [...(await w.answer(attempt)).parts]);
  assert.equal(w.f.owner.needsYou(), 0);
  await w.propose("propose_workflow_start", { ...args, entries: [String(20000001)] });
  assert.equal(w.f.owner.needsYou(), 1);
});
it("refuses a row whose fresh plan no longer matches what was reviewed while the others still run", async () => {
  const w = world(), { record } = await w.propose("propose_workflow_start", { workflow: "person-lookup", entries: entries(3), dryRun: false });
  let plans = 0;
  const plan = w.f.ports.plans.plan.bind(w.f.ports.plans);
  w.f.ports.plans.plan = input => {
    assert.ok(record.snapshot.options);
    assert.ok(typeof input === "object" && input !== null && "browserMode" in input && "captureBrowserScreenshots" in input);
    assert.equal(input.browserMode, record.snapshot.options.browserMode);
    assert.equal(input.captureBrowserScreenshots, record.snapshot.options.captureBrowserScreenshots);
    w.f.knobs.workbookVersion = ++plans === 2 ? 2 : 1;
    return plan(input);
  };
  const reply = await w.answer(w.yes(record));
  assert.deepEqual(w.states(record.snapshot.id), ["applied", "refused", "applied"]);
  assert.equal(w.f.submitted.length, 2);
  assert.deepEqual(reply.parts.map(part => part.kind), ["answered", "session", "text", "session"]);
  assert.deepEqual(reply.parts[2], { kind: "text", runs: [{ kind: "plain", text: "Not done: " }, { kind: "value", value: record.snapshot.rows[1]?.title }, { kind: "plain", text: " — " },
    { kind: "failure", code: "ASSISTANT_PROPOSAL_CHANGED", text: "Failed" }, { kind: "plain", text: `: ${ERROR_CATALOG.ASSISTANT_PROPOSAL_CHANGED.text}` }] });
  assert.match(reply.modelText, /Row 2: not done \(ASSISTANT_PROPOSAL_CHANGED\)\./u);
  assert.doesNotMatch(reply.modelText, /Lookup \d/u);
});
it("reruns an unchanged reviewed run and refuses one whose config or workbooks changed, with no command", async () => {
  for (const drift of ["none", "config", "workbook"] as const) {
    const w = world(), run = w.f.run(), token = w.table.issue("R", run.envelope.runId, "Lookup", { expand: run.envelope.runId, version: run.version });
    const { record } = await w.propose("propose_rerun", { run: token, dryRun: false });
    const [row] = record.snapshot.rows;
    assert.ok(row?.operation.kind === "rerun" && /^[0-9a-f]{64}$/u.test(row.operation.reviewed));
    w.f.clock.advanceWall(3_600_000);
    if (drift === "config") w.f.knobs.configFingerprint = "f".repeat(64);
    if (drift === "workbook") w.f.knobs.workbookVersion = 2;
    const reply = await w.answer(w.yes(record));
    assert.deepEqual(w.states(record.snapshot.id), [drift === "none" ? "applied" : "refused"], drift);
    assert.equal(w.f.submitted.length, drift === "none" ? 1 : 0, drift);
    if (drift !== "none") assert.ok(reply.parts.some(part => part.kind === "text" && part.runs.some(item => item.kind === "failure" && item.code === "ASSISTANT_PROPOSAL_CHANGED")), drift);
  }
});

it("keeps each refused command's own category and shows its fixed reason, never the kernel message", async () => {
  const w = world(), { record } = await w.propose("propose_workflow_start", { workflow: "person-lookup", entries: entries(5), dryRun: false });
  const scripted = [{ state: "conflict", currentVersion: 2 }, { state: "rejected", code: "invalid-state" }, { state: "rejected", code: "policy-refused" },
    { state: "rejected", code: "RUN_CONTINUATION_REFUSED" }];
  w.f.knobs.submit = command => { const next = scripted[w.f.submitted.length - 1]; return next === undefined ? undefined : { ...next, commandId: command.commandId, message: "kernel detail" }; };
  const reply = await w.answer(w.yes(record));
  assert.deepEqual(w.states(record.snapshot.id), ["refused", "refused", "refused", "refused", "applied"]);
  const codes = ["ASSISTANT_READ_STALE", "ASSISTANT_ROW_INVALID_STATE", "ASSISTANT_ROW_POLICY_REFUSED", "RUN_CONTINUATION_REFUSED"] as const;
  assert.deepEqual(w.f.ports.store.read(record.snapshot.id)?.rows.slice(0, 4).map(row => row.result.state === "refused" ? row.result.code : row.result.state), [...codes]);
  const lines = reply.parts.flatMap(part => part.kind === "text" && part.runs.some(item => item.kind === "failure") ? [part.runs] : []);
  assert.deepEqual(lines.map(runs => runs.flatMap(item => item.kind === "failure" ? [item.code] : [])), codes.map(code => [code]));
  assert.deepEqual(lines.map(runs => runs.at(-1)), codes.map(code => ({ kind: "plain", text: `: ${ERROR_CATALOG[code].text}` })));
  assert.doesNotMatch(JSON.stringify(reply), /kernel detail/u);
});

it("renders the files, people and EIDs Relay resolved, and the reviewed run options", () => {
  const operation = AssistantProposalOperationSchema.parse({ kind: "run-action", runId: randomUUID(), expectedVersion: 1, action: "pause" });
  const parts = assistantProposalParts({ label: "Start Emergency Contact", dryRun: true, options: { browserMode: "headed", captureBrowserScreenshots: false, priority: "interactive" }, effect: { label: "Saves", value: "Nothing", line: "Stops before the commit." }, rows: [
    { title: "Emergency Contact PDF", display: { kind: "file", fileName: "first.pdf", formType: "emergency-contact" }, operation },
    { title: "Emergency Contact PDF", display: { kind: "file", fileName: "second.pdf", formType: "emergency-contact" }, operation },
    { title: "Avery Example", display: { kind: "person", name: "Example, Avery", employeeId: "10000001" }, operation },
  ] });
  assert.deepEqual(parts[1], { kind: "bullets", items: [[{ kind: "value", value: "first.pdf" }], [{ kind: "value", value: "second.pdf" }],
    [{ kind: "value", value: "Example, Avery" }, { kind: "plain", text: " · EID " }, { kind: "value", value: "10000001" }]] });
  assert.deepEqual(parts[2], { kind: "text", runs: [{ kind: "plain", text: "Runs in a visible browser, screenshots off." }] });
  assert.deepEqual(parts[0], { kind: "text", runs: [{ kind: "plain", text: "Dry run, saves nothing. " }, { kind: "bold", text: "Start Emergency Contact" }] });
  assert.deepEqual(parts.slice(3), [{ kind: "text", runs: [{ kind: "plain", text: "Stops before the commit." }] },
    { kind: "text", runs: [{ kind: "plain", text: "Reply yes to start all 3 dry runs, or tell me which to skip or change." }] }]);
  const one = assistantProposalParts({ label: "Pause Person Lookup", dryRun: false, options: null, effect: { label: "Changes", value: "This run in the queue", line: "Changes only this run in the queue." }, rows: [{ title: "Lookup", display: { kind: "request" }, operation }] });
  assert.deepEqual(one.at(-1), { kind: "text", runs: [{ kind: "plain", text: "Reply yes to make this change, or tell me what to change." }] });
});

it("marks a rendered proposal from its own first part through answered and superseded, and leaves quoted text unmarked", async () => {
  const w = world(), prose = { kind: "text" as const, runs: [{ kind: "plain" as const, text: "The worksheet says: Reply yes to start." }] };
  const messages = () => w.storage.history.conversation(w.chat, T)?.messages ?? assert.fail();
  const issue = async () => {
    const source = w.accept(), draft = await w.tool("propose_workflow_start").prepare({ workflow: "person-lookup", entries: entries(1), dryRun: false }, w.context());
    const renderedMessageId = w.settle(source, [prose, ...assistantProposalParts(draft)]);
    return w.f.owner.issue(draft, { conversationId: w.chat, renderedMessageId, sourceMessageId: source.acceptedTurn.messageId, revision: w.storage.revision(w.chat) });
  };
  w.settle(w.accept(), [prose]);
  assert.deepEqual(w.f.owner.marks(messages()), []);
  const first = await issue();
  const plan = { steps: [{ at: 1, label: first.snapshot.label, dryRun: false, facts: first.snapshot.facts }], ask: "Reply yes to start." };
  assert.deepEqual(w.f.owner.marks(messages()), [{ messageId: first.snapshot.renderedMessageId, from: 1, plan, state: "open" }]);
  const second = await issue(), attempt = w.yes(second);
  await w.answer(attempt);
  assert.deepEqual(w.f.owner.marks(messages()), [{ messageId: first.snapshot.renderedMessageId, from: 1, plan, state: "superseded" },
    { messageId: second.snapshot.renderedMessageId, from: 1, plan, state: "answered", answer: { messageId: attempt.acceptedTurn.messageId, at: attempt.acceptedTurn.acceptedAt } }]);
});

it("names dry-run and read-only confirmation actions without promising a filing", async () => {
  const dry = world();
  const { draft } = await dry.propose("propose_workflow_start", { workflow: "separations", entries: ["4502"], dryRun: true });
  const rendered = JSON.stringify(assistantProposalParts(draft));
  assert.match(rendered, /Stops before the commit: Clear Pending Terminations\./u);
  assert.match(rendered, /Reply yes to start this dry run, or tell me what to change\./u);
  assert.equal(dry.f.submitted.length, 0);
  const read = world();
  const { draft: lookup } = await read.propose("propose_workflow_start", { workflow: "person-lookup", entries: entries(2), dryRun: false });
  assert.match(JSON.stringify(assistantProposalParts(lookup)), /Reply yes to start all 2, or tell me which to skip or change\./u);
  assert.equal(read.f.submitted.length, 0);
});

it("binds the yes to every value the proposal shows, and says each one in the message", async () => {
  const w = world();
  const { draft, record } = await w.propose("propose_workflow_start", { workflow: "separations", entries: ["4502"], dryRun: true });
  assert.deepEqual(draft.effect, { label: "Saves", value: "Nothing", line: "Stops before the commit: Clear Pending Terminations." });
  const { facts = [] } = record.snapshot;
  assert.deepEqual(facts.map(({ label }) => label), ["Saves", "Browser", "Screenshots"]);
  const parts = assistantProposalParts(draft);
  for (const { line } of facts) assert.ok(parts.some(part => part.kind === "text" && part.runs.some(run => run.kind === "plain" && run.text === line)));
  const [first, ...rest] = facts, altered = { ...record.snapshot, facts: [{ ...first, value: "Yes" }, ...rest] };
  assert.equal(AssistantProposalSnapshotSchema.safeParse(altered).success, false);
  const { facts: _facts, ...older } = record.snapshot;
  assert.equal(AssistantProposalSnapshotSchema.safeParse({ ...older, renderedDigest: assistantProposalDigest(older) }).success, true);
});

it("shows Separations document identities from the real planned canonical inputs", () => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "separations"); assert.ok(descriptor?.surfaces.inputRun);
  const planning = workflowPlanning(descriptor), schemaHash = deriveSchemaHash(descriptor.canonicalInput, "output");
  const rows = parseInputRunText(descriptor.surfaces.inputRun.parser, "4502; 4510").map(entry => {
    const submission = { ...(toRawSubmission(entry) as Record<string, unknown>), timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST" };
    return plannedRowDisplay("separations", { schemaHash, value: planning.parseCanonicalInput(planning.parseInput(submission).input) });
  });
  assert.deepEqual(rows, [{ kind: "document", documentNumber: "4502" }, { kind: "document", documentNumber: "4510" }]);
  assert.deepEqual(plannedRowDisplay("separations", { value: { documentNumber: "4502" } }), { kind: "request" });
  assert.deepEqual(plannedRowDisplay("separations", { schemaHash, value: { modelText: "4502" } }), { kind: "request" });
});

it("shows an Emergency Contact PDF start row as its attached file, never as a person", () => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "emergency-contact"); assert.ok(descriptor);
  const planning = workflowPlanning(descriptor), schemaHash = deriveSchemaHash(descriptor.canonicalInput, "output");
  const document = { id: randomUUID(), sha256: "c".repeat(64), bytes: 21, mediaType: "application/pdf" };
  const input = { schemaHash, value: planning.parseCanonicalInput(planning.parseInput({ document, readingId: randomUUID(), roster: null, reading: { kind: "subscription" }, onbaseFiling: "file" }).input) };
  assert.deepEqual(plannedRowDisplay("emergency-contact", input, () => "contact.pdf"), { kind: "file", fileName: "contact.pdf", formType: "emergency-contact" });
  assert.deepEqual(plannedRowDisplay("emergency-contact", input), { kind: "request" }, "a row with no attached file shows no file name");
});

it.each(["missing", "recorded", "mismatch", "unreadable"])("settles a lost Start reply once with %s evidence and runs the next row", async evidence => {
  const w = world(), { record } = await w.propose("propose_workflow_start", { workflow: "person-lookup", entries: entries(2), dryRun: false });
  w.f.ports.readStart = () => {
    if (evidence === "unreadable") throw new Error("unavailable");
    if (evidence === "missing") return { state: "pending" };
    const request = w.f.submitted[0]?.command;
    assert.ok(request?.family === "start");
    return { state: "recorded", request: evidence === "mismatch" ? StartCommandRequestSchema.parse({ ...request, commandId: randomUUID() }) : request,
      result: { state: "rejected", code: "RUN_START_FAILED", commandId: request.commandId, message: "Synthetic refusal" } };
  };
  w.f.knobs.submit = () => {
    if (w.f.submitted.length === 1) throw new Error("lost");
  };
  const expected = [evidence === "recorded" ? "refused" : "unknown", "applied"];
  await w.answer(w.yes(record));
  assert.deepEqual(w.states(record.snapshot.id), expected);
  if (evidence === "recorded") assert.deepEqual(w.f.ports.store.read(record.snapshot.id)?.rows[0]?.result,
    { state: "refused", commandId: w.f.submitted[0]?.command.commandId, code: "RUN_START_FAILED" });
  const [row] = record.snapshot.rows;
  assert.ok(row);
  assert.equal(w.f.ports.store.claimRow(record.snapshot.id, row.id, randomUUID()), false);
  assert.deepEqual(w.states(record.snapshot.id), expected);
});

it("stops issuing commands once the accepted turn is retired", async () => {
  const w = world(), { record } = await w.propose("propose_workflow_start", { workflow: "person-lookup", entries: entries(3), dryRun: false });
  let retired = false;
  w.f.knobs.submit = () => { retired = true; return undefined; };
  await w.answer(w.yes(record), () => { if (retired) throw new Error("assistant-turn-retired"); });
  assert.deepEqual(w.states(record.snapshot.id), ["applied", "refused", "refused"]);
  assert.equal(w.f.submitted.length, 1);
});

it("refuses a changed command at the effect hook and a stale run at yes for run actions", async () => {
  const w = world(), run = w.f.run(), token = w.table.issue("R", run.envelope.runId, "Lookup", { expand: run.envelope.runId, version: run.version });
  const { record } = await w.propose("propose_run_action", { run: token, action: "pause", check: null });
  assert.equal(record.snapshot.options, null);
  w.f.knobs.submit = command => {
    assert.throws(() => w.f.owner.assertEffect(command.commandId, CommandRequestSchema.parse({ ...command, requestedAt: "2026-11-09T12:00:01.000Z" })), /binding-mismatch/u);
    assert.doesNotThrow(() => w.f.owner.assertEffect(randomUUID()));
    return undefined;
  };
  const attempt = w.yes(record);
  await w.answer(attempt); w.settle(attempt);
  assert.equal(w.f.submitted[0]?.command.family, "run");
  assert.deepEqual(w.f.submitted[0]?.command.target, { runId: run.envelope.runId, expectedVersion: run.version });
  assert.deepEqual(w.states(record.snapshot.id), ["applied"]);

  const { record: later } = await w.propose("propose_run_action", { run: token, action: "cancel", check: null });
  w.f.ports.runs.read = runId => { const read = w.f.run(); return { state: "present", run: RunRecordSchema.parse({ ...read, envelope: { ...read.envelope, runId }, version: read.version + 1 }), disposition: "live" }; };
  await w.answer(w.yes(later));
  assert.deepEqual(w.states(later.snapshot.id), ["refused"]);
  assert.equal(w.f.submitted.length, 1);
});

it("gives a no-proof reply without opening a save-decision proposal", async () => {
  const w = world();
  const run = w.f.separation("4502", { state: "parked-write", writeIntentId: randomUUID(),
    intentGeneration: 1, parkedAt: T, code: "unknown", message: "Save outcome unknown" });
  const token = w.table.issue("R", run.envelope.runId, "Separation", { expand: run.envelope.runId, version: run.version });
  const draft = await w.tool("propose_run_action").prepare({ run: token, action: "answer-save", check: null }, w.context());
  assert.deepEqual(assistantProposalParts(draft), [{ kind: "bullets", items: [[{
    kind: "plain", text: "I don’t have a finished check that proves this record saved in UCPath.",
  }]] }]);
  assert.deepEqual(draft.rows, []);
  assert.equal(w.f.submitted.length, 0);
});

it.each(["identity-approval", "record-review"])("refuses a waiting %s as a save decision", async gateId => {
  const w = world();
  const run = w.f.separation("4502", { state: "parked-gate", gateId, resumeAt: gateId, parkedAt: "2026-10-12T12:00:00.000Z" });
  const token = w.table.issue("R", run.envelope.runId, "Separation", { expand: run.envelope.runId, version: run.version });
  const draft = await w.tool("propose_run_action").prepare({ run: token, action: "answer-save", check: null }, w.context());
  assert.deepEqual(assistantProposalParts(draft), [{ kind: "bullets", items: [[{
    kind: "plain", text: "I can only answer a waiting UCPath save decision.",
  }]] }]);
  assert.deepEqual(draft.rows, []);
  assert.equal(w.f.submitted.length, 0);
});
