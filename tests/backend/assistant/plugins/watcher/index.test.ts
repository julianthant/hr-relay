import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { AssistantToolRefusal } from "../../../../../src/backend/assistant/plugins/plugin.js";
import { watcherPlugin } from "../../../../../src/backend/assistant/plugins/watcher/index.js";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { createAssistantRunWatcher } from "../../../../../src/backend/assistant/run-watcher.js";
import type { RunWatchStore } from "../../../../../src/backend/storage/sqlite/assistant-run-watches.js";
import { ASSISTANT_FAILURES, AssistantAcceptedTurnSchema } from "../../../../../src/models/dashboard/assistant.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";

const conversationId = randomUUID(), runId = QUEUED_RUN.envelope.runId, otherId = randomUUID(), sessionId = randomUUID();
const selected = RunRecordSchema.parse({ ...QUEUED_RUN, runNumber: 12, sessionId });
const other = RunRecordSchema.parse({ ...selected, envelope: { ...selected.envelope, runId: otherId }, runNumber: 13 });
const acceptedTurn = AssistantAcceptedTurnSchema.parse({ conversationId, messageId: randomUUID(), profileId: randomUUID(),
  epoch: 1, acceptedAt: "2026-11-28T18:00:00.000Z", ordinal: 1, acceptedRevision: 2, proposalAnswer: null });
const cases = [
  ["matching number", "Watch run #12.", "Stop watching run #12.", "selected", runId, "run"],
  ["matching selection", "Watch this run.", "Stop watching this run.", "selected", runId, "run"],
  ["matching selection and number", "Watch this run #12.", "Stop watching selected run #12.", "selected", runId, "run"],
  ["selection disambiguates a workflow-local number", "Watch selected run #12.", "Stop watching this run #12.", "selected", runId, "run", true],
  ["conflicting selection and number", "Watch this run #13.", "Stop watching this run #13.", "other", runId, null],
  ["conflicting number with selected reference", "Watch selected run #13.", "Stop watching selected run #13.", "selected", runId, null],
  ["missing selection with number", "Watch selected run #13.", "Stop watching this run #13.", "other", undefined, null],
  ["number with incidental selection", "Watch the run #13.", "Stop watching run #13.", "other", runId, "run"],
  ["requested batch", "Tell me when the batch is done.", "Stop watching this batch.", "selected", runId, "batch"],
  ["different run number", "Watch run 12.", "Stop watching run 12.", "other", runId, null],
  ["ambiguous workflow-local number", "Watch run 12.", "Stop watching run 12.", "selected", undefined, null, true],
  ["batch membership without batch intent", "Watch this run.", "Stop watching this run.", "other", runId, null],
  ["unselected batch anchor", "Watch this batch.", "Stop watching this batch.", "other", runId, null],
  ["no selection", "Watch this run.", "Stop watching this run.", "selected", undefined, null],
  ["no future intent", "Tell me when this run started.", "Did I stop watching this run?", "selected", runId, null],
  ["unresolved reference", "Watch this run.", "Stop watching this run.", "unknown", runId, null],
  ["numbered batch", "Watch batch #12.", "Stop watching batch #12.", "selected", runId, null],
  ["unsafe ordinal", "Watch run #9007199254740993.", "Stop watching run #9007199254740993.", "selected", runId, null],
  ["compound scopes", "Watch this run and this batch.", "Stop watching this run and this batch.", "selected", runId, null],
] as const;

it.each(cases.flatMap(([name, add, remove, target, selectedRunId, kind, ambiguous]) => [
  { name, action: "add" as const, operatorText: add, target, selectedRunId, kind, ambiguous },
  { name, action: "remove" as const, operatorText: remove, target, selectedRunId, kind, ambiguous },
]))("binds $action to the operator's target for $name", async ({ action, operatorText, target, selectedRunId, kind, ambiguous }) => {
  const clock = manualClock(new Date(QUEUED_RUN.createdAt));
  const writes: Parameters<RunWatchStore["change"]>[0][] = [];
  const store: RunWatchStore = { change: input => { writes.push(input); },
    runIdByNumber: number => ambiguous ? undefined : [selected, other].find(run => run.runNumber === number)?.envelope.runId,
    pending: () => [], runStates: () => [], delivered() {}, view: () => ({ events: [], needsYou: 0 }) };
  const watcher = createAssistantRunWatcher({ store, clock, atomic: work => work(), assertCurrent() {},
    run: id => [selected, other].find(row => row.envelope.runId === id), batch: () => [selected, other],
    label: () => "Person Lookup", append: () => ({ state: "deferred" }) });
  const [tool] = watcherPlugin(watcher).tools;
  assert.ok(tool?.kind === "change");
  const references = createAssistantReferenceTable(1);
  const tokens = { selected: references.issue("R", runId, "run 12"), other: references.issue("R", otherId, "run 13"), unknown: "[[R99.g1]]" };
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId, operatorText,
    ...(selectedRunId === undefined ? {} : { selectedRunId }), assertCurrent() {}, assertRetainedCurrent() {}, acceptedTurn, editReads: new Map<string, string>() };
  const apply = async () => {
    const settle = await tool.change({ run: tokens[target] }, context);
    assert.deepEqual(writes, []);
    return settle();
  };
  if (kind === null) {
    await assert.rejects(apply(), error => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_WATCH_TARGET_REQUIRED"
      && ASSISTANT_FAILURES[error.code] === "Which run or batch should I watch or unwatch?");
    assert.deepEqual(writes, []);
  } else {
    await apply();
    const expectedId = kind === "batch" ? sessionId : target === "selected" ? runId : otherId;
    assert.deepEqual(writes.map(write => [write.action, write.scope]), [[action, { kind, id: expectedId }]]);
  }
});
