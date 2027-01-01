// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { describe, it } from "vitest";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { READ_ONLY_REASONS } from "../../../src/dashboard/state/dashboard-access-model.js";
import { readRunLogs } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../src/models/failures/error-catalog.js";
import { LogSample } from "../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { RunDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { UcpathReadTransactionFindings } from "../../../src/models/systems/ucpath/read-transaction-findings.js";
import { FIXTURE_FAILURE_SECTIONS } from "../../support/fixtures/dashboard/run-detail/receipts-failures.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { FIXTURE_PARKED_WRITE } from "../../support/fixtures/dashboard/run-detail/gates-park.js";
import { CommandResultSchema, DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { verifyShellCommandEffect } from "../../../src/dashboard/app/commands/command-dispatch.js";
import { AT, NOTE, OTHER, RUN, clientFor, detail, nativeOf, page, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, commandBindingFixture, serveRows } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring } from "../../support/helpers/dashboard/run-wiring-harness.js";

const mount = mountRunWiring();

const QUESTION = { title: "Did the termination save?", context: "Submit did not confirm. Check Smart HR Transactions.", choiceLabel: "Answer" };

async function showQuestion(readOnlyReason: string | undefined, decision: Readonly<Record<string, unknown>> = {}) {
  let writes = 0;
  const parked = RunDetailSectionResponseSchema.parse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, native: nativeOf(RUN, 40), runId: RUN,
    taskId: "ucpath/create-termination", decision: { ...FIXTURE_PARKED_WRITE.decision, ...QUESTION, ...decision },
    ucpathFindings: { state: "found", findings: UcpathReadTransactionFindings.example, selectorVerification: "pending-live-verification", authoritative: false, matches: [] } } });
  const servedDetail = RunDetailWireSchema.parse({ ...detail(), availableSections: ["logs", "parked-write"] });
  const client: DashboardClient = { ...clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : path.endsWith("/parked-write") ? parked : servedDetail),
    executeCommand: () => {
      writes++;
      throw new Error("a shown question must not send a command");
    } };
  const { binding } = commandBindingFixture();
  await serveRows(binding.authority.dayState.rows, client, RUN);
  await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, {
    binding: { ...binding, scope: { ...binding.scope, readOnlyReason } }, children: createElement(LogSample, { selection: selection() }) }) }));
  const card = document.querySelector<HTMLFormElement>(`form[aria-label="${QUESTION.title}"]`);
  assert.ok(card);
  return { card, text: card.textContent ?? "", buttons: [...card.querySelectorAll("button")], writes: () => writes };
}

describe("a parked question that cannot be answered", () => {
  it("shows the read-only sample its question, context and findings without an answer form", async () => {
    const { card, text, buttons, writes } = await showQuestion(READ_ONLY_REASONS.sample);
    assert.ok(text.includes(QUESTION.title));
    assert.match(text, /Submit did not confirm\. Check Smart HR Transactions/u);
    assert.match(text, /Could not verify the list/u);
    assert.ok(card.querySelector('[aria-label="UCPath found transactions"]') !== null, "the findings are missing");
    assert.doesNotMatch(text, /Answer|Confirm|Cancel run/u);
    assert.equal(text.includes(FIXTURE_PARKED_WRITE.parkedMessage), false, "the stored write message replaced the question's context");
    assert.equal(buttons.length, 0);
    await act(async () => { card.requestSubmit(); });
    assert.equal(writes(), 0);
  });

  it.each([
    { name: "while the environment is unavailable", reason: READ_ONLY_REASONS.unavailable },
    { name: "on an installed dashboard", reason: undefined },
  ])("keeps the answer form $name", async ({ reason }) => {
    const { text, buttons, writes } = await showQuestion(reason);
    assert.match(text, /Answer/u);
    assert.ok(buttons.some(button => button.type === "submit"), "the answer form has no Confirm");
    assert.equal(writes(), 0);
  });

  it("keeps the recorded answer in the read-only sample", async () => {
    const answer = { optionId: "saved", label: "Saved", at: AT, actor: { kind: "person", name: "Robin" } };
    const { text } = await showQuestion(READ_ONLY_REASONS.sample, { answer });
    assert.match(text, /Saved.*Robin/u);
  });
});

describe("served Logs wiring", () => {
  it("retains exact parked UNKNOWN identity with no submission control", async () => {
    let writes = 0;
    const parked = RunDetailSectionResponseSchema.parse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, native: nativeOf(RUN, 40), runId: RUN } });
    const servedDetail = RunDetailWireSchema.parse({ ...detail(), availableSections: ["logs", "parked-write"] });
    const client: DashboardClient = { ...clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : path.endsWith("/parked-write") ? parked : servedDetail),
      executeCommand: () => { writes++; throw new Error("unknown submit must not be retried"); } };
    const snapshot = await readRunLogs(client, selection(), new AbortController().signal);
    const projection = projectRunLogs(snapshot, client);
    const entry = projection.steps.find(step => step.id === FIXTURE_PARKED_WRITE.writeIntentId)?.entries[0];
    assert.equal(entry?.id, FIXTURE_PARKED_WRITE.writeIntentId); assert.equal(entry?.kind, "decision");
    if (entry?.kind === "decision") {
      assert.equal(entry.decision.state, "parked");
      assert.deepEqual(entry.decision.served?.options.map(option => option.label), ["Saved", "Not saved, write it again", "Mark as failed"]);
      assert.equal(entry.decision.footer, undefined);
    }
    const h = commandBindingFixture();
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { selection: selection() }) }) }));
    assert.match(document.body.textContent ?? "", /Did the write save\?/);
    assert.equal(document.querySelector('form[aria-label="Did the write save?"]')?.querySelectorAll("button").length, 2);
    assert.equal([...document.querySelectorAll("header button")].some(button => button.textContent === "Resolve"), false);
    assert.equal(writes, 0);
  });
  it("retains held-probe evidence alongside the declared parked-write recovery actions", async () => {
    const native = nativeOf(RUN, 40);
    const target = { workerId: "person-lookup-worker-1", workflowId: selection().row.workflowId, expectedVersion: 2,
      lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000",
      installationId: OTHER, profileId: NOTE, itemId: OTHER, runId: RUN, runVersion: selection().row.rowRevision,
      runAttempt: FIXTURE_PARKED_WRITE.runAttempt, traceId: native.traceId, nodeId: native.nodeId, writeIntentId: FIXTURE_PARKED_WRITE.writeIntentId,
      intentVersion: 1, intentGeneration: FIXTURE_PARKED_WRITE.generation, writeAttemptId: NOTE, bindingProofDigest: "a".repeat(64), occurrenceKeyDigest: "b".repeat(64) };
    const lastCheck = { commandId: NOTE, requestedBy: "local-operator", target, observedAt: AT, held: true, provenance: "system-probe",
      state: "ambiguous", code: "PARKED_CHECK_OCCURRENCE_UNPROVED", probeTaskId: "ucpath/match-existing-termination", evidenceDigest: "c".repeat(64) };
    const parked = RunDetailSectionResponseSchema.parse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, runId: RUN, native,
      check: { state: "available", target }, lastCheck } });
    const servedDetail = RunDetailWireSchema.parse({ ...detail(), availableSections: ["logs", "parked-write"] });
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : path.endsWith("/parked-write") ? parked : servedDetail);
    const snapshot = await readRunLogs(client, selection(), new AbortController().signal);
    const entry = projectRunLogs(snapshot, client).steps.find(step => step.id === FIXTURE_PARKED_WRITE.writeIntentId)?.entries[0];
    assert.equal(entry?.kind, "decision");
    if (entry?.kind !== "decision") throw new Error("parked decision absent");
    assert.equal(entry.decision.state, "parked");
    assert.deepEqual(entry.decision.served?.options.map(option => [option.label, option.input?.kind]), [["Saved", "text"], ["Not saved, write it again", undefined], ["Mark as failed", undefined]]);
    assert.equal(entry.decision.message, formatErrorCatalogFailure(createErrorCatalogFailure("PARKED_CHECK_OCCURRENCE_UNPROVED", {})).text);
    assert.equal(entry.decision.footer, undefined);
    const request = DashboardCommandRequestSchema.parse({ commandId: NOTE, requestedBy: "local-operator", requestedAt: AT, source: "run-detail",
      family: "worker-browser", type: "check-parked-write", target });
    const reply = CommandResultSchema.parse({ state: "applied", commandId: request.commandId,
      affectedTargets: [{ family: "worker-browser", workerId: target.workerId }, { family: "run", runId: RUN }] });
    assert.equal((await verifyShellCommandEffect(client, "2026-08-03", request, reply)).state, "matched");
    assert.equal((await verifyShellCommandEffect(client, "2026-08-03", DashboardCommandRequestSchema.parse({ ...request, commandId: OTHER }), reply)).state, "mismatch");
    const foreignProfile = DashboardCommandRequestSchema.parse({ ...request, target: { ...target, profileId: RUN } });
    assert.equal((await verifyShellCommandEffect(client, "2026-08-03", foreignProfile, reply)).state, "mismatch");
    assert.equal(RunDetailSectionResponseSchema.safeParse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, runId: RUN, native,
      check: { state: "available", target: { ...target, writeAttemptId: "invalid" } } } }).success, false);
    assert.equal(RunDetailSectionResponseSchema.safeParse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, runId: RUN, native,
      check: { state: "available", target: { ...target, runAttempt: target.runAttempt + 1 } } } }).success, false);
  });
  it("accepts the held-check command only after its exact readback settles", async () => {
    const h = commandBindingFixture();
    const selected = { ...selection(), row: { ...selection().row, workflowId: WorkflowIdSchema.parse("separations") } };
    const native = nativeOf(RUN, 40);
    const target = { workerId: "separations-worker-1", workflowId: selected.row.workflowId, expectedVersion: 2,
      lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000",
      installationId: OTHER, profileId: NOTE, itemId: OTHER, runId: RUN, runVersion: selected.row.rowRevision,
      runAttempt: FIXTURE_PARKED_WRITE.runAttempt, traceId: native.traceId, nodeId: native.nodeId, writeIntentId: FIXTURE_PARKED_WRITE.writeIntentId,
      intentVersion: 1, intentGeneration: FIXTURE_PARKED_WRITE.generation, writeAttemptId: NOTE, bindingProofDigest: "a".repeat(64), occurrenceKeyDigest: "b".repeat(64) };
    const servedDetail = RunDetailWireSchema.parse({ ...detail(selected), availableSections: ["logs", "parked-write"] });
    const sent: DashboardCommandRequest[] = [];
    let lastCheck: unknown, release!: () => void;
    const client: DashboardClient = { ...h.client, runDetail: async () => servedDetail,
      runSection: async (_run, section) => RunDetailSectionResponseSchema.parse(section === "logs" ? { section, payload: page() }
        : { section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, runId: RUN, native, check: { state: "available", target },
          ...(lastCheck === undefined ? {} : { lastCheck }) } }),
      executeCommand: async raw => {
        const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
        await new Promise<void>(resolve => { release = resolve; });
        lastCheck = { commandId: envelope.commandId, requestedBy: envelope.requestedBy, target, observedAt: AT, held: true,
          provenance: "system-probe", state: "ambiguous", code: "PARKED_CHECK_OCCURRENCE_UNPROVED",
          probeTaskId: "ucpath/match-existing-termination", evidenceDigest: "c".repeat(64) };
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId,
          affectedTargets: [{ family: "worker-browser", workerId: target.workerId }, { family: "run", runId: RUN }] });
      } };
    const request = DashboardCommandRequestSchema.parse({ commandId: NOTE, requestedBy: h.binding.scope.actorId, requestedAt: AT,
      source: "run-detail", family: "worker-browser", type: "check-parked-write", target });
    let settled = false;
    const pending = client.executeCommand(request).then(async reply => {
      const readback = await verifyShellCommandEffect(client, "2026-08-03", request, reply);
      settled = true;
      return readback;
    });
    assert.equal(sent.length, 1);
    assert.equal(settled, false);
    release();
    assert.equal((await pending).state, "matched");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].target, target);
  });
  it("keeps failed-write uncertainty and failure identity separate from retry permission", async () => {
    const original = FIXTURE_FAILURE_SECTIONS[FIXTURE_IDS.failedRun].failure;
    assert.equal(original.section, "failure");
    if (original.section !== "failure" || original.payload.state !== "available") throw new Error("failure fixture unavailable");
    const source = original.payload.value;
    const unretryableDecision = source.decision === undefined ? undefined
      : { ...source.decision, options: source.decision.options.filter(option => option.send.via !== "action" || option.send.actionKey !== source.retry?.key) };
    const failure = RunDetailSectionResponseSchema.parse({ section: "failure", payload: { state: "available", value: { ...source, retry: undefined, decision: unretryableDecision,
      runId: RUN, native: nativeOf(RUN, 40, source.nodeId), traceId: selection().row.traceId, writeState: "unknown" } } });
    const servedDetail = RunDetailWireSchema.parse({ ...detail(), availableSections: ["logs", "failure"] });
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : path.endsWith("/failure") ? failure : servedDetail);
    const snapshot = await readRunLogs(client, selection(), new AbortController().signal);
    const decision = projectRunLogs(snapshot, client).steps.find(step => step.id === source.failureId)?.entries[0];
    assert.equal(decision?.kind, "decision");
    if (decision?.kind === "decision") { assert.equal(decision.decision.state, "unconfirmed"); assert.deepEqual(decision.decision.served?.options.filter(option => /retry/iu.test(option.label)), []); assert.equal(decision.decision.caution, "The result is unknown. Check the system before continuing."); }
    const foreign = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : path.endsWith("/failure") ? original : servedDetail);
    await assert.rejects(() => readRunLogs(foreign, selection(), new AbortController().signal), /IDENTITY_MISMATCH/);
  });
});
