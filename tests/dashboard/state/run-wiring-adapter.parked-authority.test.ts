// @vitest-environment jsdom
import { FIXTURE_PARKED_WRITE } from "../../support/fixtures/dashboard/run-detail/gates-park.js";
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it } from "vitest";
import { type DashboardClient } from "../../../src/dashboard/client/index.js";
import { parkedWriteDecision } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { readRunLogs } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import type { PendingCommand } from "../../../src/dashboard/surfaces/shared/actions/actions.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { ParkedWriteDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { DashboardCommandRequestSchema, CommandResultSchema, ParkedWriteCheckTargetSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { UcpathReadTransactionFindings } from "../../../src/models/systems/ucpath/read-transaction-findings.js";
import { authorityHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { RUN, AT, NOTE, selectionAt, detailAt, native, logs } from "../../support/fixtures/dashboard/run-wiring-authority-fixtures.js";
const harness = authorityHarness(RUN, AT);
function withParkedDecision(write: ReturnType<typeof ParkedWriteDetailWireSchema.parse>) {
  return ParkedWriteDetailWireSchema.parse({ ...write, decision: parkedWriteDecision({ taskId: write.taskId, parkedCode: write.parkedCode, readBack: false, acceptsTransactionId: write.acceptsTransactionId }, write.actions) });
}
const SAVED = { text: "T123456" } as const;
const savedOf = (write: ReturnType<typeof parkedAt>) => { const option = write.decision?.options.find(({ id }) => id === "saved"); assert.ok(option); return option; };
function parkedAt(revision = 3, acceptsTransactionId = true) {
  return withParkedDecision(ParkedWriteDetailWireSchema.parse({ ...FIXTURE_PARKED_WRITE, acceptsTransactionId, runId: RUN,
    native: native(50), actions: FIXTURE_PARKED_WRITE.actions.map(action => ({ ...action, expectedVersion: revision })) }));
}
const unseen = (state: string, code: string) => ({ state, code, provenance: "not-observed" });
const probed = (state: string, code: string) => ({ state, code, provenance: "system-probe", probeTaskId: "ucpath/read-transaction-findings" });
function parkedClient(selected: LogSelection, sent: DashboardCommandRequest[], options: {
  write?: ReturnType<typeof parkedAt>;
  check?: ReturnType<typeof unseen>;
  execute?: (request: DashboardCommandRequest) => Promise<unknown>;
} = {}) {
  let version = selected.row.rowRevision.valueOf();
  let write = withParkedDecision(options.write ?? parkedAt(version));
  const client = { artifactUrl: (id: string) => `/artifacts/${id}`,
    runDetail: async () => detailAt(selected, version, { availableSections: ["logs", "parked-write"] }),
    runSection: async (_run: string, section: string) => section === "logs" ? logs()
      : RunDetailSectionResponseSchema.parse({ section: "parked-write", payload: write }),
    executeCommand: async (raw: unknown) => {
      const request = DashboardCommandRequestSchema.parse(raw); sent.push(request);
      if (options.execute !== undefined) return options.execute(request);
      if (request.family === "worker-browser" && request.type === "check-parked-write") {
        write = ParkedWriteDetailWireSchema.parse({ ...write, lastCheck: { commandId: request.commandId, requestedBy: request.requestedBy,
          target: request.target, observedAt: AT, held: true, evidenceDigest: "a".repeat(64), ...(options.check ?? unseen("unknown", "PARKED_CHECK_UNKNOWN")) } });
        return CommandResultSchema.parse({ state: "applied", commandId: request.commandId,
          affectedTargets: [{ family: "run", runId: RUN }, { family: "worker-browser", workerId: request.target.workerId }] });
      }
      version++;
      return CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: RUN }] });
    },
  } as unknown as DashboardClient;
  return { client, setWrite: (next: typeof write, revision = version) => { write = withParkedDecision(next); version = revision; } };
}
describe("served parked-write Logs decisions", () => {
  it("withholds execution callbacks for an unavailable workflow even with cached parked choices", async () => {
    const current = selectionAt(3), sent: DashboardCommandRequest[] = [];
    const selected = { ...current, row: { ...current.row, workflowUnavailable: true as const } };
    const write = parkedAt();
    const { client } = parkedClient(selected, sent, { write });
    const h = await harness(client, () => assert.fail("an unavailable workflow cannot ask for confirmation"));
    await h.render(selected);
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.onDecision, undefined);
    assert.equal(Object.hasOwn(h.state ?? {}, "onUcpathDecision"), false);
    assert.deepEqual(sent, []);
  });
  function findingsWrite() {
    const write = parkedAt();
    const recheck = write.actions.find(action => action.kind === "command" && action.command === "recheck-write");
    assert.ok(recheck?.kind === "command" && recheck.writeTarget !== undefined);
    const target = ParkedWriteCheckTargetSchema.parse({ installationId: RUN, profileId: NOTE, workerId: "separations-worker-1", expectedVersion: 2,
      lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000",
      workflowId: "separations", itemId: NOTE, runId: RUN, runVersion: 3, runAttempt: 1, traceId: write.native?.traceId, nodeId: write.native?.nodeId,
      writeIntentId: write.writeIntentId, intentVersion: 2, intentGeneration: write.generation,
      writeAttemptId: recheck.writeTarget.writeAttemptId, bindingProofDigest: recheck.writeTarget.bindingProofDigest,
      occurrenceKeyDigest: recheck.writeTarget.occurrenceKeyDigest });
    return withParkedDecision(ParkedWriteDetailWireSchema.parse({ ...write, taskId: "ucpath/create-termination", check: { state: "available", target },
      actions: [...write.actions, { ...recheck, key: "check-parked-write", command: "check-parked-write", checkTarget: target }],
      ucpathFindings: { state: "found", findings: UcpathReadTransactionFindings.example,
        selectorVerification: "pending-live-verification", authoritative: false, matches: [] } }));
  }
  function checkOf(write: ReturnType<typeof findingsWrite>) {
    const check = write.decision?.options.find(option => option.id === "check-again");
    assert.ok(check);
    return check;
  }
  it("projects retained findings at the exact parked Logs step", async () => {
    const selected = selectionAt(3), write = findingsWrite();
    const fixture = parkedClient(selected, [], { write });
    const snapshot = await readRunLogs(fixture.client, selected, new AbortController().signal);
    const projection = projectRunLogs(snapshot, fixture.client);
    assert.ok(projection.steps.some(step => step.id === write.writeIntentId));
    const entry = projection.steps.find(step => step.id === write.writeIntentId)?.entries[0];
    assert.ok(entry?.kind === "decision");
    assert.equal(entry.decision.attempt, 1);
    assert.equal(entry.decision.writeKey, `${write.writeIntentId}/${write.generation}/1`);
    assert.deepEqual(projection.ucpathFindings, { stepId: write.writeIntentId,
      presentation: { state: "found", complete: true, authoritative: false, rows: [] } });
  });
  for (const transactionNumber of [undefined, "T123456"]) it(`confirms the findings recheck with its original targets (${transactionNumber})`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const write = findingsWrite(), fixture = parkedClient(selected, sent, { write });
    const h = await harness(fixture.client, (_pending, send) => confirmations.push(send)); await h.render(selected);
    const option = transactionNumber === undefined ? checkOf(write) : savedOf(write);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, option, transactionNumber === undefined ? {} : { text: ` ${transactionNumber} ` }));
    assert.equal(sent.length, 0); assert.equal(confirmations.length, 1);
    await act(async () => confirmations[0]());
    assert.equal(sent.length, 1);
    const request = sent[0];
    if (transactionNumber === undefined) {
      assert.ok(request.family === "worker-browser" && request.type === "check-parked-write");
      assert.equal(Object.hasOwn(request, "payload"), false);
      assert.ok(write.check?.state === "available"); assert.deepEqual(request.target, write.check.target);
      return;
    }
    assert.ok(request.family === "run" && request.type === "answer-parked-write");
    const action = write.actions.find(action => action.key === "confirm-write-saved");
    assert.ok(action?.kind === "command" && action.writeTarget !== undefined);
    const { occurrenceKeyDigest, ...target } = action.writeTarget;
    assert.deepEqual(request.target, { runId: RUN, expectedVersion: 3, ...target });
    assert.deepEqual(request.payload, { occurrenceKeyDigest, choice: "saved", ...(transactionNumber === undefined ? {} : { transactionId: transactionNumber }) });
  });
  it("refuses findings submitted/absent decisions and invalid typed IDs while selector authority is pending", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const h = await harness(parkedClient(selected, sent, { write: findingsWrite() }).client, (_pending, send) => confirmations.push(send));
    await h.render(selected);
    const write = findingsWrite(), saved = savedOf(write);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, { ...saved, id: "submitted" }, SAVED));
    await act(async () => h.state?.onDecision?.(write.writeIntentId, { ...saved, id: "not-submitted" }, {}));
    await act(async () => h.state?.onDecision?.(write.writeIntentId, saved, { text: "invalid" }));
    assert.equal(confirmations.length, 0); assert.equal(sent.length, 0);
  });
  it("disables table commands without an admitted idle-worker check", async () => {
    const selected = selectionAt(3), write = findingsWrite();
    const unavailable = ParkedWriteDetailWireSchema.parse({ ...write, check: { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" },
      actions: write.actions.filter(action => action.kind !== "command" || action.command !== "check-parked-write") });
    const sent: DashboardCommandRequest[] = [];
    const h = await harness(parkedClient(selected, sent, { write: unavailable }).client, () => assert.fail("no check offered"));
    await h.render(selected);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, checkOf(write), {}));
    assert.deepEqual(sent, []);
    assert.equal(Object.hasOwn(h.state ?? {}, "onUcpathDecision"), false);
  });
  async function heldQuestion() {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [], write = findingsWrite();
    const fixture = parkedClient(selected, sent, { write }), h = await harness(fixture.client, (_pending, send) => confirmations.push(send));
    await h.render(selected);
    return { sent, confirmations, write, fixture, h };
  }
  it("drops a held number after a new check at the same write version", async () => {
    const { sent, confirmations, write, fixture, h } = await heldQuestion();
    await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    assert.ok(write.check?.state === "available");
    fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, lastCheck: { commandId: NOTE, requestedBy: "local-operator", target: write.check.target,
      observedAt: AT, held: true, evidenceDigest: "a".repeat(64), ...unseen("unknown", "PARKED_CHECK_UNKNOWN") } }));
    await h.serve();
    await h.render(selectionAt(3));
    await act(async () => confirmations[0]());
    assert.deepEqual(sent, []);
  });
  it("refuses a held confirmation after its worker lifetime changes", async () => {
    const { sent, confirmations, write, fixture, h } = await heldQuestion();
    await act(async () => h.state?.onDecision?.(write.writeIntentId, checkOf(write), {}));
    assert.ok(write.check?.state === "available");
    const target = { ...write.check.target, lifetimeId: "bbbbbbbb-0002-4000-8000-000200000000" };
    fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, check: { state: "available", target },
      actions: write.actions.map(action => action.kind === "command" && action.command === "check-parked-write" ? { ...action, checkTarget: target } : action) }));
    await h.serve(); await h.render(selectionAt(3)); await act(async () => confirmations[0]());
    assert.equal(sent.length, 0); assert.equal(h.outcomes.at(-1)?.kind, "refused");
  });
  it("allows another held check after a settled result serves a new worker target", async () => {
    const { sent, confirmations, write, fixture, h } = await heldQuestion();
    await act(async () => h.state?.onDecision?.(write.writeIntentId, checkOf(write), {}));
    await act(async () => confirmations[0]()); assert.equal(h.state?.command?.state, "settled");
    assert.ok(write.check?.state === "available");
    const target = { ...write.check.target, expectedVersion: 3, lifetimeId: "bbbbbbbb-0002-4000-8000-000200000000" };
    fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, check: { state: "available", target },
      actions: write.actions.map(action => action.kind === "command" && action.command === "check-parked-write" ? { ...action, checkTarget: target } : action) }));
    await h.serve();
    await h.render(selectionAt(3));
    assert.ok(h.state?.onDecision);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, checkOf(write), {}));
    assert.equal(confirmations.length, 2); await act(async () => confirmations[1]());
    assert.equal(sent.length, 2); assert.notEqual(sent[0].commandId, sent[1].commandId);
    assert.ok(sent[1].family === "worker-browser" && sent[1].type === "check-parked-write");
    assert.equal(sent[1].target.lifetimeId, "bbbbbbbb-0002-4000-8000-000200000000");
  });
  for (const changed of [false, true]) it(`restores an uncertain held check and replays only its original occurrence (${changed})`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [], write = findingsWrite();
    let replay = false;
    const fixture = parkedClient(selected, sent, { write, execute: async request => {
      assert.ok(request.family === "worker-browser" && request.type === "check-parked-write");
      if (!replay) throw new Error("reply lost");
      fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, lastCheck: { commandId: request.commandId, requestedBy: request.requestedBy,
        target: request.target, observedAt: AT, held: true, state: "unknown", code: "PARKED_CHECK_UNKNOWN", provenance: "not-observed", evidenceDigest: "a".repeat(64) } }));
      return CommandResultSchema.parse({ state: "already-applied", commandId: request.commandId,
        affectedTargets: [{ family: "run", runId: RUN }, { family: "worker-browser", workerId: request.target.workerId }] });
    } });
    const h = await harness(fixture.client, (_pending, send) => confirmations.push(send)); await h.serve(); await h.render(selected);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, checkOf(write), {}));
    await act(async () => confirmations[0]());
    assert.equal(h.state?.command?.state, "uncertain");
    fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, generation: changed ? 2 : 1,
      check: { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" },
      actions: write.actions.filter(action => action.kind !== "command" || action.command !== "check-parked-write")
        .map(action => action.kind === "command" ? { ...action, writeTarget: { ...action.writeTarget, intentGeneration: changed ? 2 : 1 } } : action) }));
    await h.serve(); await h.render(selected, 1); assert.equal(h.state?.command?.state, "uncertain");
    replay = true; await act(async () => h.state?.replay?.());
    assert.equal(sent.length, changed ? 1 : 2);
    if (changed) assert.equal(h.outcomes.at(-1)?.kind, "refused");
    else { assert.deepEqual(sent[1], sent[0]); assert.equal(h.state?.command?.state, "settled"); }
  });
  it("refuses the findings confirmation after the original write target changes", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const write = findingsWrite(), fixture = parkedClient(selected, sent, { write });
    const h = await harness(fixture.client, (_pending, send) => confirmations.push(send)); await h.render(selected);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    const checkTarget = write.check?.state === "available" ? { ...write.check.target, intentGeneration: 2 } : undefined;
    fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, generation: 2,
      check: { state: "available", target: checkTarget }, actions: write.actions.map(action => action.kind === "command"
      ? { ...action, writeTarget: { ...action.writeTarget, intentGeneration: 2 }, ...(action.checkTarget === undefined ? {} : { checkTarget }) } : action) }));
    await h.serve(); await h.render(selectionAt(3)); await act(async () => confirmations[0]());
    assert.equal(sent.length, 0); assert.equal(h.outcomes.at(-1)?.kind, "refused");
  });
  for (const [acceptsId, choice, answer, verb, transactionId] of [
    [true, "saved", { text: " T123456 " }, "recheck-write", "T123456"],
    [true, "not-saved", {}, "resolve-write-absent", undefined],
    [false, "saved", SAVED, "recheck-write", undefined],
    [false, "not-saved", {}, "resolve-write-absent", undefined],
  ] as const) it(`confirms and dispatches ${verb} (${acceptsId}, ${choice}, ${transactionId})`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: { pending: PendingCommand; send: () => void }[] = [];
    const write = parkedAt(3, acceptsId);
    const { client } = parkedClient(selected, sent, { write });
    const h = await harness(client, (pending, send) => confirmations.push({ pending, send }));
    await h.render(selected);
    const action = write.decision!.options.find(({ id }) => id === choice); assert.ok(action);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, action, answer));
    assert.equal(sent.length, 0); assert.equal(confirmations.length, 1);
    const expected = write.actions.find(action => action.kind === "command" && action.command === verb
      && action.confirmsSaved === (verb === "recheck-write" ? true : undefined));
    assert.ok(expected?.kind === "command");
    assert.deepEqual(confirmations[0].pending.action, expected);
    await act(async () => confirmations[0].send());
    assert.equal(sent.length, 1);
    const request = sent[0];
    assert.ok(request.family === "run" && (request.type === "answer-parked-write" || request.type === "resolve-write-absent"));
    const { occurrenceKeyDigest, ...writeTarget } = expected.writeTarget!;
    assert.deepEqual(request.target, { runId: RUN, expectedVersion: 3, ...writeTarget });
    assert.deepEqual(request.payload, { occurrenceKeyDigest, ...(verb === "recheck-write" ? { choice: "saved" } : {}),
      ...(transactionId === undefined ? {} : { transactionId }) });
    assert.equal(h.state?.command?.state, "settled"); assert.equal(h.refreshed, 0);
    assert.equal(h.state?.command?.feedback, "Answer sent.");
  });
  it("sends nothing for Saved without its transaction number when the system issues one", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const write = parkedAt(3, true);
    const h = await harness(parkedClient(selected, sent, { write }).client, (_pending, send) => confirmations.push(send)); await h.render(selected);
    const saved = write.decision!.options.find(({ id }) => id === "saved"); assert.ok(saved);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, saved, {}));
    await act(async () => h.state?.onDecision?.(write.writeIntentId, saved, { text: "123456" }));
    assert.equal(confirmations.length, 0); assert.equal(sent.length, 0);
  });
  for (const change of ["version", "generation", "intent", "attempt"] as const) it(`refuses confirmation after the parked ${change} changes`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const write = parkedAt(); const fixture = parkedClient(selected, sent);
    const h = await harness(fixture.client, (_pending, send) => confirmations.push(send)); await h.render(selected);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, write.decision!.options.find(({ id }) => id === "not-saved")!, {}));
    const next = { ...write, ...(change === "generation" ? { generation: 2 } : {}),
      ...(change === "intent" ? { writeIntentId: NOTE } : {}),
      actions: write.actions.map(action => action.kind !== "command" ? action : { ...action, expectedVersion: change === "version" ? 4 : 3,
        writeTarget: { ...action.writeTarget, ...(change === "generation" ? { intentGeneration: 2 } : {}),
          ...(change === "intent" ? { writeIntentId: NOTE } : {}), ...(change === "attempt" ? { writeAttemptId: NOTE } : {}) } }) };
    fixture.setWrite(ParkedWriteDetailWireSchema.parse(next), change === "version" ? 4 : 3);
    await h.serve(); await h.render(selectionAt(change === "version" ? 4 : 3));
    await act(async () => confirmations[0]());
    assert.equal(sent.length, 0); assert.equal(h.outcomes.at(-1)?.kind, "refused");
  });
  for (const { result, facts, toasts } of [
    { result: "rejected", facts: { code: "invalid-state" }, toasts: ["refused", "refused"] },
    { result: "conflict", facts: { currentVersion: 4 }, toasts: ["refused", "conflict"] },
  ]) it(`retains pending and ${result} feedback and allows a new confirmed decision after refusal`, async () => {
    let release: ((value: unknown) => void) | undefined;
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirms: (() => void)[] = [];
    const fixture = parkedClient(selected, sent, { execute: () => new Promise(resolve => { release = resolve; }) });
    const h = await harness(fixture.client, (_pending, send) => confirms.push(send)); await h.render(selected);
    const write = parkedAt(), action = savedOf(write);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, action, SAVED));
    await act(async () => confirms[0]());
    assert.equal(h.state?.command?.state, "pending"); assert.equal(h.state?.onDecision, undefined);
    await act(async () => confirms[0]()); assert.equal(sent.length, 1);
    assert.deepEqual(h.outcomes.map(outcome => outcome.kind), ["refused"]);
    await act(async () => release?.(CommandResultSchema.parse({ state: result, commandId: sent[0].commandId, message: "No longer parked", ...facts })));
    assert.equal(h.state?.command?.state, "refused"); assert.ok(h.state?.command?.feedback); assert.ok(h.state?.onDecision);
    assert.equal(h.state?.commandEntryId, write.writeIntentId);
    assert.deepEqual(h.outcomes.map(outcome => outcome.kind), toasts);
    await h.render(selectionAt(3), 1);
    assert.equal(h.state?.command?.state, "refused"); assert.ok(h.state?.command?.feedback); assert.ok(h.state?.onDecision);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, action, SAVED)); assert.equal(confirms.length, 2);
  });
  it("keeps a refused answer's sentence in a toast after the run moves on", async () => {
    const selected = selectionAt(3);
    const sent: DashboardCommandRequest[] = [];
    const confirms: (() => void)[] = [];
    const fixture = parkedClient(selected, sent, { execute: async request => CommandResultSchema.parse({ state: "rejected", commandId: request.commandId,
      message: "No longer parked", code: "invalid-state" }) });
    const h = await harness(fixture.client, (_pending, send) => confirms.push(send));
    await h.render(selected);
    const write = parkedAt();
    await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    await act(async () => confirms[0]());
    const sentence = h.state?.command?.feedback;
    assert.ok(sentence);
    fixture.setWrite(parkedAt(4), 4);
    await h.serve();
    await h.render(selectionAt(4));
    assert.equal(h.state?.command, undefined);
    assert.deepEqual(h.outcomes.map(outcome => "feedback" in outcome && outcome.feedback.text), [sentence]);
  });
  it.each([
    { check: unseen("unknown", "PARKED_CHECK_UNKNOWN"), says: "Checked. Still unclear." },
    { check: unseen("unavailable", "PARKED_CHECK_UNAVAILABLE"), says: "This held write cannot be checked right now. It stays held." },
    { check: probed("absent", "PARKED_CHECK_ABSENT"), says: "The target state was not found. The write stays held." },
    { check: probed("ambiguous", "PARKED_CHECK_AMBIGUOUS"), says: "The target state is unclear. The write stays held." },
    { check: probed("ambiguous", "PARKED_CHECK_OCCURRENCE_UNPROVED"),
      says: "A matching state was found, but not tied to the original attempt. Write stays held." },
  ])("says what a finished check found, never that it saved ($check.code)", async ({ check, says }) => {
    const selected = selectionAt(3);
    const confirms: (() => void)[] = [];
    const write = findingsWrite();
    const h = await harness(parkedClient(selected, [], { write, check }).client, (_pending, send) => confirms.push(send));
    await h.render(selected);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, checkOf(write), {}));
    await act(async () => confirms[0]());
    assert.equal(h.state?.command?.state, "settled");
    assert.equal(h.state?.command?.feedback, says);
  });
  it("restores uncertainty after remount, replays the exact request and settles on matching readback", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirms: (() => void)[] = [];
    let replay = false;
    const fixture = parkedClient(selected, sent, { execute: async request => {
      if (!replay) throw new Error("reply lost");
      fixture.setWrite(parkedAt(4), 4);
      return CommandResultSchema.parse({ state: "already-applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: RUN }] });
    } });
    const h = await harness(fixture.client, (_pending, send) => confirms.push(send)); await h.serve(); await h.render(selected);
    const write = parkedAt(); await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    await act(async () => confirms[0]());
    assert.equal(h.state?.command?.state, "uncertain"); assert.equal(h.state?.onDecision, undefined);
    await h.render(selectionAt(3), 1);
    assert.equal(h.state?.command?.state, "uncertain"); assert.ok(h.state?.replay);
    replay = true; await act(async () => h.state?.replay?.());
    assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]); assert.equal(h.state?.command?.state, "settled"); assert.equal(h.refreshed, 0);
  });
  it("retains an uncertain attempt but refuses to replay it after a new intent generation", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirms: (() => void)[] = [];
    const fixture = parkedClient(selected, sent, { execute: async () => { throw new Error("reply lost"); } });
    const h = await harness(fixture.client, (_pending, send) => confirms.push(send)); await h.render(selected);
    const write = parkedAt(); await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    await act(async () => confirms[0]());
    fixture.setWrite(ParkedWriteDetailWireSchema.parse({ ...write, generation: 2, actions: write.actions.map(action => action.kind === "command"
      ? { ...action, writeTarget: { ...action.writeTarget, intentGeneration: 2 } } : action) }));
    await h.serve(); await h.render(selectionAt(3));
    await act(async () => h.state?.replay?.());
    assert.equal(sent.length, 1); assert.equal(h.state?.command?.state, "uncertain"); assert.equal(h.outcomes.at(-1)?.kind, "refused");
  });
  it("offers the next parked decision after an accepted recheck returns with new authority", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirms: (() => void)[] = [];
    const fixture = parkedClient(selected, sent);
    const h = await harness(fixture.client, (_pending, send) => confirms.push(send)); await h.render(selected);
    const write = parkedAt(); await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    await act(async () => confirms[0]()); assert.equal(h.state?.command?.state, "settled");
    fixture.setWrite(parkedAt(4), 4); await h.serve(); await h.render(selectionAt(4));
    assert.ok(h.state?.onDecision); assert.equal(h.state?.command, undefined);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(parkedAt(4)), SAVED));
    await act(async () => confirms[1]()); assert.equal(sent.length, 2); assert.notEqual(sent[0].commandId, sent[1].commandId);
  });
  it("sends nothing without the served confirmation port", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [];
    const h = await harness(parkedClient(selected, sent).client); await h.render(selected);
    const write = parkedAt(); await act(async () => h.state?.onDecision?.(write.writeIntentId, savedOf(write), SAVED));
    assert.equal(sent.length, 0);
  });
});
describe("a panel that arrives before its day admits", () => {
  it("offers no parked-write answer or UCPath check until the day is admitted", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const write = parkedAt();
    const h = await harness(parkedClient(selected, sent, { write }).client, (_pending, send) => confirmations.push(send));
    h.day = { state: "loading" }; await h.render(selected);
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.onDecision, undefined);
    assert.equal(Object.hasOwn(h.state ?? {}, "onUcpathDecision"), false);
    h.day = { state: "loaded", value: FIXTURE_DAY_WIRE }; await h.render(selected);
    assert.ok(h.state?.onDecision);
    await act(async () => h.state?.onDecision?.(write.writeIntentId, write.decision!.options.find(({ id }) => id === "not-saved")!, {}));
    assert.equal(confirmations.length, 1); assert.equal(sent.length, 0);
  });
});
