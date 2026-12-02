import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { Hono } from "hono";
import { z } from "zod";
import { assistantValueBindings } from "../../../src/backend/app/composition/dashboard/assistant.js";
import { createAssistantActivityQuery } from "../../../src/backend/assistant/activity.js";
import { AssistantActivityToolOutputSchema, activityPlugin } from "../../../src/backend/assistant/plugins/activity/index.js";
import { createAssistantPlugins } from "../../../src/backend/assistant/plugins/registry.js";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { resolveAssistantReply } from "../../../src/backend/assistant/replies.js";
import type { AssistantM1HistoryRepository } from "../../../src/backend/storage/sqlite/assistant-history.js";
import { registerAssistantRoutes } from "../../../src/backend/transports/http/routes/assistant.js";
import type { DashboardApp } from "../../../src/backend/transports/http/routes/api-types.js";
import { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantProposalRow } from "../../../src/models/dashboard/assistant.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { CommandRequestSchema, NotificationCommandRequestSchema, StartCommandRequestSchema, type CommandResult } from "../../../src/rules/commands/commands.js";
import { openBoundDatabaseFixture } from "../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../support/helpers/backend/dashboard-harness.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { CONFIG_SNAPSHOT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { seedSyntheticRuntimeConfig } from "../../support/fixtures/operator-command-fixtures.js";
import { testWorkerPorts } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { personLookupDescriptor, separationsDescriptor } from "../../support/helpers/registered-workflows.js";

const owners: { close(): Promise<void> }[] = [];
const USAGE = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const words = (text: string) => [{ kind: "text" as const, runs: [{ kind: "plain" as const, text }] }];
function activityContext(conversationId: string) {
  return { signal: new AbortController().signal, references: createAssistantReferenceTable(1), conversationId,
    actorId: "local-operator", operatorText: "What did you do today?", assertCurrent() {}, assertRetainedCurrent() {} };
}
function readActivityTool(query: ReturnType<typeof createAssistantActivityQuery>, conversationId: string, offset: number | null = null) {
  const [tool] = activityPlugin(query.readForModel).tools;
  assert.ok(tool?.kind === "read");
  return tool.invoke({ offset }, activityContext(conversationId));
}
function accept(history: AssistantM1HistoryRepository, input: Readonly<{ conversationId: string; messageId: string; text: string; modelText: string; now: string }>, expectedRevision = 1) {
  const accepted = history.accept({ ...input, expectedRevision, subjectRef: null, attachments: [], proposalAnswer: null });
  if (accepted.state !== "accepted") assert.fail("turn not accepted");
  return accepted;
}
afterEach(async () => { for (const owner of owners.splice(0)) await owner.close(); });

async function world(assertCurrent: () => void = () => {}, workflowLabel = (id: string): string | undefined =>
  id === separationsDescriptor.id ? separationsDescriptor.label : personLookupDescriptor.label) {
  const fixture = await openBoundDatabaseFixture("assistant-activity-test"); owners.push(fixture);
  const clock = manualClock(new Date("2026-11-06T20:00:00.000Z"));
  fixture.database.bindAssistantEpoch(() => 1);
  const history = fixture.database.authority.assistantHistory;
  const query = createAssistantActivityQuery({ database: fixture.database, clock,
    assertCurrent, workflowLabel });
  const refuse = (acceptedAt: string, settledAt: string) => {
    const conversationId = randomUUID(), messageId = randomUUID();
    history.apply({ operation: "create", conversationId, title: "Private chat title" }, acceptedAt);
    history.settle(accept(history, { conversationId, messageId, text: "Private question", modelText: "Private model text", now: acceptedAt }),
      { delivery: "refused", code: "ASSISTANT_LIMIT", usage: USAGE }, settledAt);
    return messageId;
  };
  return { ...fixture, clock, history, query, refuse };
}

it("serves uncached activity through HTTP, validates search, and refuses unavailable profile reads", async () => {
  let current = true;
  const w = await world(() => { if (!current) throw new Error("Private profile context expired"); });
  const id = w.refuse("2026-11-06T10:00:00.000Z", "2026-11-06T10:01:00.000Z");
  const app: DashboardApp = new Hono();
  registerAssistantRoutes(app, { async respond() { throw new Error("unexpected inference"); }, activity: w.query.read });
  const url = "http://127.0.0.1:3938/api/v1/assistant/activity";
  const response = await app.request(`${url}?search=REFUSED`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { day: "2026-11-06", rows: [{ id, label: "Request refused", at: "2026-11-06T10:01:00.000Z" }] });
  assert.deepEqual(await (await app.request(`${url}?search=Private`)).json(), { day: "2026-11-06", rows: [] });
  assert.equal((await app.request(`${url}?search=${"x".repeat(201)}`)).status, 400);
  assert.equal((await app.request(`${url}?profileId=${randomUUID()}`)).status, 400);
  current = false;
  const stale = await app.request(url);
  assert.equal(stale.status, 503);
  assert.equal(stale.headers.get("cache-control"), "no-store");
  assert.equal((await stale.text()).includes("Private"), false);
  const unavailable: DashboardApp = new Hono(); registerAssistantRoutes(unavailable, undefined);
  assert.equal((await unavailable.request(url)).status, 503);
});

it.each([
  { dryRun: false, registered: true }, { dryRun: true, registered: true }, { dryRun: false, registered: false },
])("serves start and rerun activity with dry run $dryRun and registered workflow $registered", async ({ dryRun, registered }) => {
  const w = await world(undefined, () => registered ? separationsDescriptor.label : undefined), day = "2026-11-06", sourceDay = "2026-11-05";
  const other = w.refuse("2026-11-06T10:00:00.000Z", "2026-11-06T10:01:00.000Z");
  const at = `${day}T12:00:00.000Z`, workflow = separationsDescriptor.id;
  const proposalStore = w.database.authority.assistantProposals;
  seedSyntheticRuntimeConfig(w.database);
  w.database.authority.configSnapshots.insert(CONFIG_SNAPSHOT);
  testWorkerPorts(w.database, w.clock, { path: w.path, descriptor: separationsDescriptor, poolIndex: 1 });
  const source = runRecordOf({ seed: 74, workflow, descriptor: separationsDescriptor, enqueuedAt: `${sourceDay}T20:00:00.000Z` });
  const started = runRecordOf({ seed: 75, workflow, descriptor: separationsDescriptor, enqueuedAt: at, dryRun });
  const rerun = runRecordOf({ seed: 76, workflow, descriptor: separationsDescriptor, enqueuedAt: at, dryRun });
  for (const run of [source, started, rerun]) w.database.authority.runs.enqueue(run);
  const reviewed = FingerprintSchema.parse("a".repeat(64));
  const start: AssistantProposalRow["operation"] = { kind: "workflow-start", workflowId: workflow, submission: { documentNumber: "4502" }, reviewed };
  const repeat: AssistantProposalRow["operation"] = { kind: "rerun", runId: source.envelope.runId, expectedVersion: source.version, selectedStepKeys: [], reviewed };
  const suffix = dryRun ? " (dry run)" : "";
  const workflowLabel = registered ? separationsDescriptor.label : "Unavailable workflow";

  for (const [index, { operation, result, proposed, answered, target }] of [
    { operation: start, result: started.envelope.runId, proposed: `Proposed: Start ${workflowLabel}`, answered: `Approved: Start ${workflowLabel}`, target: started },
    { operation: repeat, result: rerun.envelope.runId, proposed: `Proposed: Rerun ${workflowLabel}`, answered: `Approved: Rerun ${workflowLabel}`, target: rerun },
    { operation: repeat, result: randomUUID(), proposed: `Proposed: Rerun ${workflowLabel}`, answered: `Approved: Rerun ${workflowLabel}`, target: source },
    { operation: repeat, result: undefined, proposed: `Proposed: Rerun ${workflowLabel}`, answered: `Refused: Rerun ${workflowLabel}`, target: source },
  ].entries()) {
    const conversationId = randomUUID(), messageId = randomUUID(), renderedMessageId = randomUUID(), rowId = randomUUID();
    w.history.apply({ operation: "create", conversationId, title: "Synthetic proposal" }, at);
    const revision = w.history.settle(accept(w.history, { conversationId, messageId, text: "Prepare", modelText: "Prepare", now: at }),
      { delivery: "answered", usage: USAGE, reply: { id: renderedMessageId, kind: "answer", parts: words("Ready for review"), modelText: "Ready for review" } }, at);
    assert.ok(revision !== undefined);
    const draft = { id: randomUUID(), profileId: w.database.getMeta().profileId, conversationId, sourceMessageId: messageId, renderedMessageId, revision,
      label: "Ready for review", dryRun, options: { browserMode: "headless", captureBrowserScreenshots: true, priority: "interactive" } as const, createdAt: at,
      rows: [{ id: rowId, ordinal: 1, title: "Private row title", display: { kind: "request" } as const, operation }] };
    const snapshot = AssistantProposalSnapshotSchema.parse({ ...draft, renderedDigest: assistantProposalDigest(draft) });
    proposalStore.issue(snapshot);

    const binding = { proposalId: snapshot.id, proposalRevision: snapshot.revision, renderedMessageId, renderedDigest: snapshot.renderedDigest };
    const answeredAt = `${day}T12:00:0${String(index + 1)}.000Z`;
    const attempt = w.history.accept({ conversationId, messageId: randomUUID(), expectedRevision: revision, text: "Yes", modelText: "Yes", now: answeredAt,
      subjectRef: null, attachments: [], proposalAnswer: binding });
    assert.ok(attempt.state === "accepted");
    assert.equal(proposalStore.claimAnswer({ ...binding, attempt, now: answeredAt }), true);
    if (result === undefined) proposalStore.settleRow(snapshot.id, rowId, { state: "refused", code: "ASSISTANT_PROPOSAL_CHANGED", commandId: null });
    else {
      const commandId = randomUUID();
      assert.equal(proposalStore.claimRow(snapshot.id, rowId, commandId), true);
      proposalStore.settleRow(snapshot.id, rowId, { state: "applied", commandId, runIds: [result] });
    }
    assert.ok(w.history.settle(attempt, { delivery: "answered", usage: USAGE }, answeredAt));

    const rows = w.query.read().rows;
    assert.equal(rows.find(row => row.id === other)?.label, "Request refused");
    assert.equal(rows.find(row => row.id === renderedMessageId)?.label, proposed + suffix);
    assert.deepEqual(rows.find(row => row.id === rowId), { id: rowId, label: answered + suffix, at: answeredAt,
      target: { kind: "run", runId: target.envelope.runId, day: target === source ? sourceDay : day, section: "logs" } });
    const tool = AssistantActivityToolOutputSchema.parse(await readActivityTool(w.query, conversationId));
    assert.ok(tool.rows.some(row => row.label === proposed + suffix && row.at === at));
    assert.deepEqual(tool.rows[0], { label: answered + suffix, at: answeredAt, run: "[[R1.g1]]" });
  }
});

it("serves recorded refusals by settlement time in the dashboard day, newest first, without message text", async () => {
  const w = await world();
  const first = w.refuse("2026-11-06T07:59:00.000Z", "2026-11-06T08:00:00.000Z");
  w.refuse("2026-11-06T07:00:00.000Z", "2026-11-06T07:59:59.999Z");
  const last = w.refuse("2026-11-06T19:00:00.000Z", "2026-11-06T19:01:00.000Z");
  assert.deepEqual(w.query.read(), { day: "2026-11-06", rows: [
    { id: last, label: "Request refused", at: "2026-11-06T19:01:00.000Z" },
    { id: first, label: "Request refused", at: "2026-11-06T08:00:00.000Z" },
  ] });
});

it("counts the whole Activity day on the first page and keeps follow-up pages small", async () => {
  const w = await world(), conversationId = randomUUID(), day = "2026-11-06";
  w.history.apply({ operation: "create", conversationId, title: "Activity history" }, `${day}T10:00:00.000Z`);
  let revision = 1;
  const rows = Array.from({ length: 21 }, (_, index) => {
    const at = `${day}T10:${String(index).padStart(2, "0")}:00.000Z`;
    const turn = accept(w.history, { conversationId, messageId: randomUUID(), text: "Private question", modelText: "Private model text", now: at }, revision);
    const settled = w.history.settle(turn, { delivery: "refused", code: "ASSISTANT_LIMIT", usage: USAGE }, at);
    assert.ok(settled !== undefined);
    revision = settled;
    return { at, label: "Request refused", run: null };
  }).reverse();
  const first = await readActivityTool(w.query, conversationId);
  assert.deepEqual(first, { day, total: 21, counts: [{ action: "request", status: "refused", count: 21 }], nextOffset: 20, rows: rows.slice(0, 20) });
  const second = await readActivityTool(w.query, conversationId, 20);
  assert.deepEqual(second, { day, total: 21, counts: null, nextOffset: null, rows: rows.slice(20) });
});

it("opens a started read-only session for its owning profile on the Pacific day it was enqueued", async () => {
  const w = await world();
  const claimedAt = "2026-11-05T23:59:00.000Z", enqueuedAt = "2026-11-06T08:00:00.000Z";
  const conversationId = randomUUID(), messageId = randomUUID(), actionId = randomUUID();
  const run = runRecordOf({ seed: 72, enqueuedAt, displayName: "Private person and session title" });
  seedSyntheticRuntimeConfig(w.database);
  w.database.authority.configSnapshots.insert(CONFIG_SNAPSHOT);
  testWorkerPorts(w.database, w.clock, { path: w.path, descriptor: personLookupDescriptor, poolIndex: 1 });
  w.history.apply({ operation: "create", conversationId, title: "Private chat title" }, claimedAt);
  const { acceptedTurn } = accept(w.history, { conversationId, messageId, text: "Private question", modelText: "Private model text", now: claimedAt });
  const fingerprint = "a".repeat(64), sessions = w.database.authority.assistantProposals.sessions;
  assert.equal(sessions.claim({ actionId, acceptedTurn, approvalMode: "ask", dryRun: false,
    contractFingerprint: fingerprint, requestDigest: fingerprint, claimedAt,
    command: { commandId: randomUUID(), requestedAt: claimedAt, requestedBy: "local-operator", source: "assistant", family: "start", type: "start-run",
      target: { workflowId: "person-lookup", startPlanId: randomUUID(), expectedVersion: 1 },
      payload: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint,
        canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint } } }), true);
  w.database.authority.runs.enqueue(run);
  assert.deepEqual(w.query.read().rows, []);
  sessions.settle(actionId, { state: "started", runIds: [run.envelope.runId] });

  const { rows } = w.query.read();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.label, "Started Person Lookup");
  assert.equal(rows[0]?.at, enqueuedAt);
  assert.deepEqual(rows[0]?.target, { kind: "run", runId: run.envelope.runId, day: "2026-11-06", section: "logs" });
  assert.deepEqual(await readActivityTool(w.query, conversationId), { day: "2026-11-06", total: 1, counts: [{ action: "start-run", status: "started", count: 1 }], nextOffset: null,
    rows: [{ label: "Started Person Lookup", at: enqueuedAt, run: "[[R1.g1]]" }] });
  const foreign = await world();
  assert.notEqual(foreign.database.getMeta().profileId, w.database.getMeta().profileId);
  assert.deepEqual(foreign.query.read().rows, []);
  w.clock.setWall(new Date("2026-11-06T07:59:59.999Z"));
  assert.deepEqual(w.query.read(), { day: "2026-11-05", rows: [] });
  w.clock.setWall(new Date("2026-11-07T08:00:00.000Z"));
  assert.deepEqual(w.query.read().rows, []);
});

it.each(["applied", "rejected"] as const)("serves %s notification edits at their audit time without history messages or notification values", async outcome => {
  const w = await world(), profileId = w.database.getMeta().profileId;
  const at = "2026-11-06T07:59:00.000Z", completedAt = "2026-11-06T08:00:00.000Z", expiresAt = "2026-11-06T08:01:00.000Z";
  const authorization = w.database.authority.assistantAuthorization, id = randomUUID(), chatId = randomUUID();
  const command = NotificationCommandRequestSchema.options[0].parse({ commandId: randomUUID(), requestedAt: at, requestedBy: "local-operator", source: "assistant",
    family: "notification", type: "notification-read", target: { notificationId: randomUUID(), actorId: "local-operator", expectedVersion: 1 } });
  authorization.createChat({ id: chatId, profileId, epoch: 1, createdAt: at, expiresAt });
  authorization.createAction({ id, chatId, manifest: { revision: 1, entries: [] },
    binding: { profileId, accountSessionEpoch: 1, manifestRevision: 1, family: "notification", action: command.type, classification: "local-write",
      commandId: command.commandId, target: command.target, subject: { kind: "none" }, options: { kind: "none" }, configDescriptor: { kind: "none" } },
    command, plan: null, revision: 1, state: "prepared", result: null, createdAt: at, expiresAt });
  const result: CommandResult = outcome === "applied" ? { state: "applied", commandId: command.commandId, affectedTargets: [{ family: "notification", notificationId: command.target.notificationId }] }
    : { state: "rejected", commandId: command.commandId, code: "policy-refused", message: "Private notification detail" };
  authorization.transition(id, 1, "approved"); authorization.transition(id, 2, "claimed"); authorization.transition(id, 3, "settled", result);
  w.database.authority.commands.insert(command);
  w.database.authority.commandAudits.insert({ auditId: randomUUID(), request: command, result, completedAt, versionChanges: [], affectedDependencyIds: [] });
  const label = outcome === "applied" ? "Marked notification read" : "Refused: Mark notification read";
  const generation = w.database.getMeta().authorityGeneration;
  assert.deepEqual(w.query.read(), { day: "2026-11-06", rows: [{ id, label, at: completedAt }] });
  assert.equal(w.database.getMeta().authorityGeneration, generation);
  assert.deepEqual(w.query.read("private").rows, []);
  assert.equal(w.query.read("NOTIFICATION").rows.length, 1);
  const foreign = await world();
  assert.deepEqual(foreign.query.read().rows, []);
  w.clock.setWall(new Date("2026-11-07T08:00:00.000Z"));
  assert.deepEqual(w.query.read(), { day: "2026-11-07", rows: [] });
});

it("searches the name line case-insensitively, ignores private chat content, and serves an empty new day", async () => {
  const w = await world(), id = w.refuse("2026-11-06T10:00:00.000Z", "2026-11-06T10:01:00.000Z");
  assert.deepEqual(w.query.read("  REFUSED  ").rows, [{ id, label: "Request refused", at: "2026-11-06T10:01:00.000Z" }]);
  assert.deepEqual(w.query.read("Private").rows, []);
  assert.throws(() => w.query.read("x".repeat(201)));
  w.clock.setWall(new Date("2026-11-07T08:00:00.000Z"));
  assert.deepEqual(w.query.read(), { day: "2026-11-07", rows: [] });
});

it("keeps names for available workbook references and shows other retained edits as text", async () => {
  const w = await world(), conversationId = randomUUID();
  const library = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository: w.database.authority.workbooks, clock: w.clock });
  const recordEdit = (libraryId: string, name: string, at: string) => {
    const id = randomUUID(), editChat = randomUUID();
    const label = `Renamed ${name}`;
    w.history.apply({ operation: "create", conversationId: editChat, title: "Private title" }, at);
    const { acceptedTurn } = accept(w.history, { conversationId: editChat, messageId: randomUUID(), text: "Private question", modelText: "Private text", now: at });
    w.database.authority.assistantAppliedEdits.insert({ id, turn: acceptedTurn, actorId: "local-operator", committedAt: at, label,
      details: { kind: "spreadsheets", libraryId, command: "rename", location: { kind: "workbook" },
        ownerRevision: { version: 1, revision: 2 }, prior: "Private previous name", next: name } });
    return { id, label, at, libraryId, name };
  };
  const books = [
    { name: "Private Alpha Workbook", at: "2026-11-06T11:00:00.000Z" },
    { name: "Private Beta Workbook", at: "2026-11-06T10:00:00.000Z" },
  ].map(({ name, at }) => {
    const { libraryId } = library.create({ name, themes: [], hasFormulas: false,
      sheets: [{ id: randomUUID(), name: "Sheet", width: 1, hidden: [], headerRow: 1, rows: [{ id: randomUUID(), cells: [{ value: "Header" }] }] }] });
    return recordEdit(libraryId, name, at);
  });
  assert.deepEqual(w.query.read().rows, books.map(({ id, label, at, libraryId }) => ({ id, label, at, target: { kind: "workbook", libraryId } })));

  const unused = () => { throw new Error("unused Activity dependency"); };
  const tools = createAssistantPlugins({ workbooks: () => library, search: unused, runDetail: unused, ucpathCheckResult: unused, runReferenceLabel: unused,
    findLookupRuns: unused, notifications: unused, attachment: unused, settings: unused, facts: unused }, w.query.readForModel).flatMap(plugin => plugin.tools);
  const activity = tools.find(tool => tool.name === "list_today_activity"), spreadsheets = tools.find(tool => tool.name === "read_spreadsheets");
  assert.ok(activity?.kind === "read" && spreadsheets?.kind === "read");
  const context = activityContext(conversationId), sheets = ["[[S1.g1]]", "[[S2.g1]]"];
  assert.deepEqual(await activity.invoke({ offset: null }, context), { day: "2026-11-06", total: 2,
    counts: [{ action: "edit-spreadsheets", status: "applied", count: 2 }], nextOffset: null,
    rows: books.map(({ at }, index) => ({ label: "Changed a spreadsheet", at, run: null, sheet: sheets[index] })) });
  const listed = await spreadsheets.invoke({ view: "list", sheet: null, limit: 10 }, context);
  const listing = z.object({ sheets: z.array(z.object({ sheet: z.string() })) }).parse(listed);
  assert.deepEqual(listing.sheets.map(item => item.sheet).sort(), sheets);
  for (const [index, sheet] of sheets.entries()) {
    assert.equal(context.references.resolve(sheet, ["S"]).target, books[index]?.libraryId);
    assert.deepEqual(resolveAssistantReply(sheet, context.references, assistantValueBindings(context.references)),
      [{ kind: "text", runs: [{ kind: "value", value: books[index]?.name }] }]);
  }
  const serialized = JSON.stringify(listed);
  for (const { libraryId, name } of books) assert.ok(!serialized.includes(libraryId) && !serialized.includes(name));

  const [removed, retained] = books;
  assert.ok(removed && retained);
  library.localLibraryAction(removed.libraryId, { operationId: randomUUID(), expectedRevision: 1, expectedVersion: 1,
    change: { kind: "remove" } }, w.clock.now().toISOString());
  const unavailableId = randomUUID(), unavailableName = "Private Unavailable Workbook";
  const record = library.read(retained.libraryId);
  w.database.authority.workbooks.create({ ...record, libraryId: unavailableId,
    workbook: { ...record.workbook, libraryId: unavailableId, name: unavailableName } },
    { kind: "unavailable", code: "WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE" });
  const unavailable = recordEdit(unavailableId, unavailableName, "2026-11-06T09:00:00.000Z");

  assert.deepEqual(w.query.read().rows, [
    { id: removed.id, label: removed.label, at: removed.at },
    { id: retained.id, label: retained.label, at: retained.at, target: { kind: "workbook", libraryId: retained.libraryId } },
    { id: unavailable.id, label: unavailable.label, at: unavailable.at },
  ]);
  assert.deepEqual(await activity.invoke({ offset: null }, context), { day: "2026-11-06", total: 3,
    counts: [{ action: "edit-spreadsheets", status: "applied", count: 3 }], nextOffset: null,
    rows: [
      { label: "Changed a spreadsheet", at: removed.at, run: null },
      { label: "Changed a spreadsheet", at: retained.at, run: null, sheet: sheets[1] },
      { label: "Changed a spreadsheet", at: unavailable.at, run: null },
    ] });
});

it("serves an old proposal's metadata without guessing a spreadsheet action from its caption", async () => {
  const w = await world(), conversationId = randomUUID(), messageId = randomUUID(), proposalId = randomUUID(), actionId = randomUUID();
  const proposedAt = "2026-11-06T10:00:00.000Z";
  w.history.apply({ operation: "create", conversationId, title: "Private title" }, proposedAt);
  w.history.settle(accept(w.history, { conversationId, messageId, text: "Private question", modelText: "Private text", now: proposedAt }),
    { delivery: "answered", usage: USAGE, reply: { id: proposalId, kind: "proposal", actionId, parts: words("Private spreadsheet caption"), modelText: "Private replay caption" } }, proposedAt);
  assert.deepEqual(w.query.read(), { day: "2026-11-06", rows: [{ id: proposalId, label: "Proposed change", at: proposedAt }] });
  assert.deepEqual(w.query.read("spreadsheet").rows, []);
});

it("names an old card's canonical proposal from its action metadata, whatever the action's outcome", async () => {
  const w = await world(), profileId = w.database.getMeta().profileId;
  const at = "2026-11-06T12:00:00.000Z", expiresAt = "2026-11-07T12:00:00.000Z";
  const authorization = w.database.authority.assistantAuthorization;
  const run = runRecordOf({ seed: 73, enqueuedAt: at });
  seedSyntheticRuntimeConfig(w.database);
  w.database.authority.configSnapshots.insert(CONFIG_SNAPSHOT);
  testWorkerPorts(w.database, w.clock, { path: w.path, descriptor: personLookupDescriptor, poolIndex: 1 });
  w.database.authority.runs.enqueue(run);
  for (const outcome of ["applied", "cancelled", "rejected", "unknown"] as const) {
    const conversationId = randomUUID(), messageId = randomUUID(), proposalId = randomUUID(), actionId = randomUUID(), chatId = randomUUID();
    const fingerprint = "a".repeat(64);
    const command = StartCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: at, requestedBy: "local-operator", source: "assistant",
      family: "start", type: "start-run", target: { workflowId: "person-lookup", startPlanId: randomUUID(), expectedVersion: 1 },
      payload: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint, canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint } });
    authorization.createChat({ id: chatId, profileId, epoch: 1, createdAt: at, expiresAt });
    authorization.createAction({ id: actionId, chatId, manifest: { revision: 1, entries: [] },
      binding: { profileId, accountSessionEpoch: 1, manifestRevision: 1, family: "start", action: "start-run", classification: "external-submit",
        commandId: command.commandId, target: command.target, subject: { kind: "none" }, options: { kind: "none" }, configDescriptor: { kind: "none" } },
      command, plan: { startPlanId: command.target.startPlanId, version: 1, ...command.payload, expiresAt },
      revision: 1, state: "prepared", result: null, createdAt: at, expiresAt });
    w.history.apply({ operation: "create", conversationId, title: "Private name" }, at);
    w.history.settle(accept(w.history, { conversationId, messageId, text: "Private question", modelText: "Private replay", now: at }),
      { delivery: "answered", usage: USAGE, reply: { id: proposalId, kind: "proposal", actionId, parts: words("Private proposal"), modelText: "Private reply" } }, at);
    if (outcome === "cancelled") authorization.transition(actionId, 1, "cancelled");
    else {
      authorization.transition(actionId, 1, "approved"); authorization.transition(actionId, 2, "claimed");
      if (outcome === "unknown") authorization.transition(actionId, 3, "unknown");
      else authorization.transition(actionId, 3, "settled", outcome === "applied"
        ? { state: "applied", commandId: command.commandId, affectedTargets: [{ family: "start", ...command.target }, { family: "run", runId: run.envelope.runId }] }
        : { state: "rejected", commandId: command.commandId, code: "policy-refused", message: "Private refusal detail" });
    }
    const rows = w.query.read().rows;
    assert.deepEqual(rows.find(row => row.id === proposalId), { id: proposalId, label: "Proposed: Start Person Lookup", at });
    if (outcome === "applied") {
      const id = randomUUID();
      // Seed the retained decision shape from before the typed-yes writer used ordinary answers.
      using raw = new DatabaseSync(w.path);
      raw.prepare("INSERT INTO assistant_messages VALUES(?,?,3,'assistant','decision','Private replay',NULL,?,'settled',NULL,?,?,?)")
        .run(id, conversationId, actionId, JSON.stringify({ parts: words("Private decision"), recording: { kind: "unrecorded", usage: { state: "unrecorded" } } }), at, at);
      assert.deepEqual(w.query.read().rows.find(row => row.id === id), { id, label: "Approved: Start Person Lookup", at,
        target: { kind: "run", runId: run.envelope.runId, day: "2026-11-06", section: "logs" } });
    }
  }
});

it.each([true, false])("names a run action without exposing its display name (run retained: %s)", async retained => {
  const w = await world(), profileId = w.database.getMeta().profileId;
  const at = "2026-11-06T12:00:00.000Z", expiresAt = "2026-11-06T13:00:00.000Z";
  const run = runRecordOf({ seed: 71, enqueuedAt: "2026-11-05T20:00:00.000Z", displayName: "Private person and run title" });
  if (retained) {
    seedSyntheticRuntimeConfig(w.database);
    w.database.authority.configSnapshots.insert(CONFIG_SNAPSHOT);
    testWorkerPorts(w.database, w.clock, { path: w.path, descriptor: personLookupDescriptor, poolIndex: 1 });
    w.database.authority.runs.enqueue(run);
  }
  const command = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: at, requestedBy: "local-operator", source: "assistant",
    family: "run", type: "pause", target: { runId: run.envelope.runId, expectedVersion: run.version } });
  const authorization = w.database.authority.assistantAuthorization, chatId = randomUUID(), actionId = randomUUID();
  authorization.createChat({ id: chatId, profileId, epoch: 1, createdAt: at, expiresAt });
  authorization.createAction({ id: actionId, chatId, manifest: { revision: 1, entries: [] },
    binding: { profileId, accountSessionEpoch: 1, manifestRevision: 1, family: "run", action: "pause", classification: "local-write",
      commandId: command.commandId, target: command.target, subject: { kind: "none" }, options: { kind: "none" }, configDescriptor: { kind: "none" } },
    command, plan: null, revision: 1, state: "prepared", result: null, createdAt: at, expiresAt });
  const conversationId = randomUUID(), messageId = randomUUID(), id = randomUUID();
  w.history.apply({ operation: "create", conversationId, title: "Private chat title" }, at);
  w.history.settle(accept(w.history, { conversationId, messageId, text: "Private question", modelText: "Private model text", now: at }),
    { delivery: "answered", usage: USAGE, reply: { id, kind: "proposal", actionId, parts: words("Private caption"), modelText: "Private caption" } }, at);
  assert.deepEqual(w.query.read().rows, [retained
    ? { id, label: "Proposed: Pause Person Lookup", at, target: { kind: "run", runId: run.envelope.runId, day: "2026-11-05", section: "logs" } }
    : { id, label: "Proposed: Pause a run after its current step", at }]);
});
